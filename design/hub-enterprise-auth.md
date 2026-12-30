# Enterprise hub authentication and per-contributor dispatch: design

**What problem this solves.** Jig's optional [hub](../GLOSSARY.md) already lets
several hosts share one [world view](../GLOSSARY.md), coordinate launches with
[hub claims](../GLOSSARY.md#hub-claim), and assign single-writer repository
duties through [owner leases](../GLOSSARY.md#owner-lease). When an engineering
organization of 20 to 50 contributors adopts the hub alongside one or more
always-on repository owner hosts, operational gaps appear:

- **Every dashboard viewer needs a private-network front and a static grant.**
  Teams that do not share one private overlay network (or whose contributors
  use corporate laptops with an existing identity provider) have no way to sign
  in to the hub directly, and an administrator must hand-edit static grant
  lines for every reader.
- **Host enrollment bottlenecks on one administrator.** Every contributor
  laptop must wait for a person with access to the hub's operating-system user
  to run `jig hub approve <code>` by hand, turning onboarding and credential
  recovery into a manual queue.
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

This is the design of [plan.md](plan.md) item 63. What of it is live on the
hosted Hub, and the first delivery (company sign-in through OIDC, before the
waves below), are in
[The hosted Hub: what is live, and company sign-in first](#the-hosted-hub-what-is-live-and-company-sign-in-first).
Enterprise IdP human sign-in and host self-enrollment are
post-cutover extensions under the [hosted hub communication protocol](hub-protocol/README.md)
and align with
[ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-16--hosted-application-and-managed-mode-v111)
(v1.11, superseding v1.10 where the two differ on `RFC 9421` host proofs,
[recovery epoch](../GLOSSARY.md#recovery-epoch), dual-fingerprint enrollment
and retirement of offline fallback for managed work). It builds directly on:

- the hub's [portable core](../GLOSSARY.md) (`plugin/hub/core/`), partitioned
  [Drizzle](../GLOSSARY.md) SQLite storage (`plugin/hub/storage/`), host
  enrollment (`plugin/hub/core/host-enrollment.ts`), viewer grants
  (`plugin/hub/core/feed-grants.ts`), source feed (`plugin/hub/core/feed-routes.ts`,
  `plugin/hub/core/feed-fold.ts`) and repository owner leases
  ([control-plane.md](control-plane.md), [plugin/hub/README.md](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/README.md));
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
  OAuth access token after sign-in. A person's writes (merging, answering parked
  decisions, `jig send`) still go from the person's own machine or browser
  under their own credentials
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
  hub. What the hub stores per contributor is strictly viewer identity
  (including verified identity assertions and sealed group claims), repository
  authorization grants, and enrolled host ownership (`owner_viewer`).

## The hosted Hub: what is live, and company sign-in first

This section restates the design for the hosted Hub as it runs today
([hosted-hub.md](hosted-hub.md)). Where it and the sections below differ, this
section holds. The sections below keep the full design of every wave. They
name files from before the Hub moved under `packages/`; the table in
[Where the design's parts live now](#where-the-designs-parts-live-now) maps
them.

### Two rulings

- **Company sign-in does not wait for PostgreSQL.** It runs beside the
  [PostgreSQL work](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-23--postgresql-runs-the-same-storage-operations-v120).
  The Hub's SQLite storage serves it; nothing in it needs a second engine.
- **The first delivery is reached only over the private network.** A person
  opens the page through the [private-network front](../GLOSSARY.md), as
  today, and then signs in with their company's identity provider. The
  identity provider says who the person is; the private network limits who can
  reach the page at all. A public address is a later step of its own, with its
  own security review.

The maintainers decided both on 2026-12-24.

### What is live

| Part | Where | State |
| --- | --- | --- |
| Browser sessions: the `__Host-jig_session` cookie, `/auth/me`, `/auth/logout`, `/auth/logout-all` | `packages/hub/src/server/routes.ts`, `packages/hub/src/identity/viewer-handlers.ts` | Live. `logout-all` also ends the tokens made from the person's sessions. |
| Signing in: `/auth/login` and `/auth/callback`, and the sign-ins under way | `packages/hub/src/identity/sign-in.ts`, `packages/hub/src/identity/sign-in-flows.ts`, `packages/hub/src/program/provider-sign-in.ts` | Live where `oidc` is configured. The front passes them on when it names the `auth` listener's socket. |
| Opening a session for a person whose sign-in was verified | `openSession` in `packages/hub/src/identity/viewer-sessions.ts` | Live, called by `companySignIn` only. A session lasts 12 hours. |
| Storing a session: only its hash, as a credential of the directory, through the recovery log | `admitSession` in `packages/hub/src/storage/viewers.ts` | Live. Refuses a person who is revoked, or has neither a current grant nor a mapped group. |
| Access by provider group: the mapping `oidc.groupGrants`, applied to the groups kept with the session, beside the per-person grant | `packages/hub/src/core/viewer/access.ts`, `packages/hub/src/core/viewer/group-access.ts`, `packages/hub/src/program/oidc-config.ts` | Live. `openSession` applies it when a session opens, and every request of that session again. |
| From checked claims to a session or the refusal page | `companySignIn` in `packages/hub/src/identity/company-sign-in.ts` | Live, called by `/auth/callback`. |
| A separate `auth` listener that reads only the session cookie | `authenticateViewer` in `packages/hub/src/server/auth.ts`; `authMode` (`front`, `hub`, `both`) in `packages/hub/src/program/config.ts` | Live. The installer writes `front`, or `both` with `--oidc-file` (`tools/hub-install/company-sign-in.ts`). |
| CSRF check on every state-changing request: exact `Origin` and a per-session token | `verifyCsrf` in `packages/hub/src/server/auth.ts` | Live. |
| Viewer names in separate namespaces: `front:`, `github:`, `oidc:`, `service:` | `packages/hub/src/identity/viewer-names.ts` | Live. An `oidc:` name is made from a checked sign-in or, with `oidc-subject:`, from the subject at the provider. |
| A grant per person: repositories, capabilities (`work.read`, `work.operate`, `work.merge`, `health.read`, `fleet.read`, `fleet.admin`), a host scope, a revision and an end date | `LiveViewerGrant` in `packages/hub/src/core/viewer/ports.ts` | Live. |
| `doctor`: the settings, the secret's file and the provider's discovery document, and from the running Hub the names of another issuer, the front grants, how many groups and named people company sign-in lets in (not whether a group has members) and what became of the groups of each sign-in | `packages/hub/src/program/doctor.ts`, `packages/hub/src/identity/sign-in-report.ts`; `tools/hub-install/doctor.ts` adds the dashboard's host name | Live. |
| The administrator's commands: `allow`, `revoke viewer`, `viewers`, `token` | `packages/hub/src/program/administration-cli.ts` | Live. Revoking ends a person's sessions and tokens at once. |
| The front: names the person from the private network, passes only listed headers, and speaks for that person to the Hub | `packages/front/src/front.ts` | Live. It passes no cookie with that name. |
| "Sign in with your company": the offer on the page, `/auth/*` and session requests passed to the `auth` listener without the front's identity, a limit per person | `packages/front/src/company-sign-in.ts`, `packages/app/src/company-sign-in.ts` | Live where `hubAuthSocketPath` is set in `front.json`. |
| Sign-in to GitHub from the page (device flow), for merging as the person | `packages/front/src/github-sign-in.ts` | Live. It gives the browser a GitHub token; it does not tell the Hub who the person is. |
| Checks of an outside address: HTTPS only, public addresses only, address pinned after lookup | `packages/hub/src/push/egress.ts` | Live, for Web Push endpoints; the OIDC core uses them too. |
| Governed outbound calls: budget, circuit breaker, closed failure classes | `packages/hub/src/core/governed-call.ts` | Live. |
| [OIDC](../GLOSSARY.md#oidc) core: discovery, key-set cache, code exchange, ID token check | `packages/hub/src/oidc/` | Live, called by the sign-in routes. |
| A `team-scoped` host scope in the protocol | `packages/protocol/src/contract/definitions/viewer-1.ts` | Live. It shows the hosts of the teams that name the group ([teams](hub-two-people.md#what-t2-builds-5040)). |

Not built: host self-enrollment and contributor mode.

### The first delivery: one company, one OIDC provider, Okta first

One Hub serves one company with one OIDC provider. Okta is the first provider
it is proved against; nothing in the code is Okta-specific. People sign in on
the front's page with the authorization code flow, PKCE and a client secret.
The administrator decides who may do what, by the person's groups at the
provider or per person.

| Step | What | Size | Waits for | Done when |
| --- | --- | --- | --- | --- |
| O1 | This restatement. | M (docs) | — | A fresh session reviewed it; merged. |
| O2 | OIDC core: discovery, key-set cache, ID token check, all through the governed outbound transport. No routes. | M | O1 | Okta-shaped fixtures pass, and a newly published key is accepted after one fetch. A wrong issuer, audience, expiry or nonce, `alg: none`, a `kid` still unknown after one fetch, a removed key, a private address and a redirect all fail closed. |
| O3 | `/auth/login` and `/auth/callback`: state, PKCE, nonce, a flow used once. Calls `openSession`. Settings `oidc`, with the client secret in a file. | L | O2 | Its tests grant the person with `allow oidc:<name>`, which works today. A token names the session that made it, and `logout-all` ends it. Replay, an open redirect, session fixation, a missing flow cookie and spoofed front headers are refused. A browser with no cookies signs in against a fake provider. |
| O4 | Who may do what (L: it reaches the measurement, health and push reads too): a mapping from provider groups to access, `allow` and `revoke viewer` by the provider's subject, and a revoked person kept out. An unknown person gets a plain refusal page and nothing else. | L | O2; accepted with O3's callback | A person with neither a mapped group nor a per-person grant sees nothing. After `revoke viewer`, a fresh sign-in by a member of a mapped group is refused until `allow`, also for a person whose only access was a group. Two groups, or a group and the per-person grant, never give a (repository, capability) pair that neither gives alone; merging works only on the per-person grant's repositories. A group's host scope shows hosts only on that group's repositories. Measurement, health and push work for a person with group access only. A narrowed mapping applies at the first request after the Hub starts with it. `revoke viewer` ends a session at once. |
| O5 | Front: "Sign in with your company". `/auth/*` and the session cookie pass to the Hub's `auth` listener. The owner keeps the front identity (`both`). The installer learns `authMode: both`, the `auth` listener and `oidc`. | M | O3, and the next Hub release (39) installed | Sign-in from a phone and a laptop against a fake provider. Sign-in by the front identity still works unchanged. |
| O6 | Proof for two people: an administrator (group access, and merging through a per-person grant naming their GitHub login) and a reader of one repository, over every feed operation, merging, dispatch and the host views. A `doctor` check of the OIDC settings. | M | O4, O5 | The reader sees nothing of other repositories or hosts and cannot merge. Revoking mid-session ends the session, and signing in again stays refused. |
| O7 | Live on an Okta test tenant, with a proved way back. | S (ops) | O6, the tenant | Two test users from two groups sign in; each sees only their own grant. Sign-in through the front works as before. |

The steps are tracked as #5033 to #5039 under #3585. O3 and O4 can be built
side by side after O2. O5 can start against a fake
provider once O3's routes are fixed. Teams follow O7, as #3809
([scenarios for two people on one repository](hub-two-people.md)), #5040,
#3849 and #3586 under #3539.

**The settings.** The Hub's configuration gains `oidc` (the sections below
call it `auth.oidc`): `issuer` (exact, HTTPS), `clientId`, `clientSecretFile`
(mode `0600`, read by the Hub's user only), `scopes` (`openid`, `profile`,
`email`, and `groups` when groups are mapped), `endpointHosts` (hosts other
than the issuer's that its endpoints may name; empty for Okta), `groupClaim`
and `groupGrants`. Each entry of `groupGrants` names one group value and the
repositories (or `all`: every repository the Hub serves at the time of the
request), capabilities and host scope it gives. `work.merge`, `fleet.admin` and
`teams.configure` are refused there: merging needs the person's GitHub login,
which only a per-person grant names, and administering the fleet or setting up
teams stays a per-person decision. The redirect address is derived from `dashboardOrigin` as
`<dashboardOrigin>/auth/callback`, never configured apart from it. Startup
refuses `oidc` unless `authMode` is `both` (the first delivery is reached
through the front only), a `dashboardOrigin` or an issuer that is not HTTPS,
and a secret file whose mode is not `0600`. The Hub reads
its settings and the secret file at startup, so a changed mapping or a
rotated secret takes effect when the Hub starts with it. The groups kept with a
session are those of one issuer and one claim, so a start with another `issuer`
or `groupClaim` ends every session that signing in opened, with the tokens made
in them. So does a start without `oidc`: turning it on again brings nobody back.
A token that an administrator made on the server goes on until its own end.

With Okta, the first delivery uses the organization's own authorization
server: the issuer is the Okta domain itself. It puts a `groups` claim in the
ID token of this flow only when the app has a groups claim filter in Okta and
the sign-in asks for the `groups` scope; the scope alone is not enough. The
keys of `groupGrants` are the values the provider sends. Okta's organization
server sends group names, which are not unique everywhere and may come from
another directory; the app's groups claim filter narrows the claim to the
groups meant for the Hub. The provider does not say whether it is set, so
`doctor` judges it by the sign-ins since the Hub started, and the live step
checks it. Okta fails the request when more than 100 of a person's groups match the
filter. On a provider where people can create groups, the mapping names group
IDs. A missing claim, a claim that is not a list of strings, and a provider's
"too many groups" marker all count as no groups, and the refusal page and
`doctor` say so.

**The person's name.** A signed-in person is
`oidc:` followed by the lowercase hex SHA-256 of the issuer, a zero byte and
the subject (`sub`). The issuer and subject together never change for one
person, and the digest fits the characters and the 128-character limit of
`viewer-names.ts`. Email and display name are shown, never used as the name or
for access. A change of issuer (another authorization server) or of app
registration, at a provider whose subjects differ per app, gives everyone a
new name and leaves every per-person grant behind; `doctor` warns when the
configured issuer differs from the one the stored names were made under: the
issuer of the last start before the name was first written.
`allow` and `revoke viewer` also take the provider's subject (Okta's user ID)
and compute the name from it, so the administrator ties the name to a person
they can see at the provider, never only to what a person sent them.

**Where access lives.**

- **The person's viewer record** carries the grant revision and whether the
  person is revoked. A group member's first sign-in creates it with no
  per-person terms and the end of that session as its end date, in the same
  step as `admitSession`, never over an existing record (so a revocation made
  by subject before a first sign-in holds), and it reaches every partition
  that checks the revision before the browser returns to the page.
- **The per-person grant**, from `allow`, stored as today. Signing in never
  writes it.
- **The groups verified at sign-in**, kept with that session and ending
  with it. The group part of the person's access is the mapping the Hub runs
  with, applied to those groups, on every request.

**Access is a set of (repository, capability) pairs.** A request is allowed
when the per-person grant gives that pair, or one mapped group of the session
gives that pair; parts are never merged into one wider grant, so two groups,
or a group and the per-person grant, never combine into a pair neither gives.
A group's host scope applies only with that group's own repositories and
capabilities, so host facts on a repository's rows follow the part that gives
that repository. Merging is allowed only on the per-person grant's
repositories, under its GitHub login.

The viewer record's liveness (not revoked, its own end date) is checked apart
from the per-person grant's end date: a record made by sign-in stores the end
of the person's newest session as its end date and moves it at each sign-in,
and an expired per-person grant gives nothing but does not stop the group
part. An end date only stops access; it never lifts a revocation, whose mark
has no end. The places that read access outside a request, or from the stored
grant alone, read the group part from the session they belong to: the
measurement and health reads, and Web Push delivery (a push subscription
already names its session). Without that, group access would silently fail
there; writing groups into the stored grant is not the fix.

A sign-in that changes nothing raises no revision. Moving the end date is a
change: the directory refuses another end date under the same revision
(`storage/directory.ts`), so it raises the revision and is propagated like the
first. The person's other sessions and tokens go on in both cases, because
each request reads the current grant and only a token from a later revision
than the grant is refused. A merge the person left waiting is bound to the
revision it was asked under (`storage/standing-merge.ts`), so O4 keeps it
through a change of the end date alone. The email and display name of the last sign-in
are kept beside the viewer record, not in it, so writing them raises no
revision. The Hub keeps the mapping it last ran with and its digest; a changed
mapping, which takes effect when the Hub starts with it, raises the revision
of every person it narrows. A token's record names the session that made it,
and a refreshed token keeps that name: the token carries the session's group
part only until the session ends, and ends with `logout-all`. Its per-person
part lasts until the token's own end, at most 24 hours after it was issued
(`core/viewer/tokens.ts`), and refreshing it needs an open session.

**A revoked person stays refused.** `revoke viewer` marks the person revoked
and ends their sessions and tokens, also when the person has no per-person
grant (today it refuses a viewer without a record, `storage/viewers.ts`).
`admitSession` refuses a revoked person in the same step that admits the
session, whatever their groups, so a revoke cannot slip between a check and
the admission. Only `allow` lifts it; for an `oidc:` name, `allow` may give
no terms and then lifts the revocation and clears the old terms, so a
merging right never comes back unasked.

**From sign-in to session.** `/auth/login` and `/auth/callback` are the only
routes on the `auth` listener served without a session.

1. `GET /auth/login` makes a flow: random state, a PKCE verifier and a nonce.
   It keeps their hashes, the sealed verifier and the page to return to for
   10 minutes, in the Hub process's memory, out of the directory and the
   recovery log; a restart drops open flows, and their people sign in again.
   It binds the flow to a `__Host-jig_flow` cookie (`HttpOnly`, `Secure`,
   `SameSite=Lax`, `Path=/`) and redirects to the provider's authorization
   endpoint with `response_type=code`, `code_challenge_method=S256` and the
   answer in the query. `?return=` names the page to go back to. A provider
   whose discovery does not list `S256` gets no sign-in, and the Hub's log and
   `doctor` say why.
2. `GET /auth/callback` requires that cookie, deletes the flow in the same
   step that reads it, and only then exchanges the code at the token endpoint
   with the verifier and the client secret. A callback carrying `error`
   deletes the flow and shows the refusal page, never the provider's
   `error_description`.
3. The Hub checks the ID token (below), discards the access token and the ID
   token, and works out the group part.
4. If the person is not revoked and holds a per-person grant or a group part,
   it ends any session the request carried, opens a new one and returns to the
   stored page. Otherwise it shows the refusal page.

**The ID token check (O2).**

- The discovery document comes from `<issuer>/.well-known/openid-configuration`
  and its `issuer` must equal the configured one exactly. The Hub uses only
  three of the endpoints it names, the authorization and token endpoints and
  `jwks_uri`; each must be HTTPS on the issuer's host or a host of
  `endpointHosts`, so a changed discovery document cannot send the client
  secret or keys anywhere the administrator did not name. Others are ignored.
- Every call to the provider is HTTPS, to a public address checked after
  lookup and pinned (the checks `push/egress.ts` makes for Web Push, without
  its list of push hosts), follows no redirect, and goes through the governed
  outbound transport
  ([ADR-0021](../docs/adr/ADR-0021-outbound-calls-are-governed.md)) under a
  key and budget share of its own. A provider on a private address is
  refused in the first delivery; tests put their fake provider behind the
  outbound port, not on a private address. A provider that does not answer
  refuses new sign-ins; sessions already open go on. A refused code
  (`invalid_grant`) is the person's failure, never counted toward opening the
  breaker; a refused client (`invalid_client`) is reported to the operator.
- The signature is checked with Web Crypto against a key of the cached key set
  whose `kid` matches. A key that names its algorithm must name the token's;
  one that does not must be of the key type that algorithm needs. `RS256` and `ES256` only; `none` and symmetric algorithms are
  refused. Okta signs with `RS256`.
- `iss` equals the issuer. `aud` is exactly the client ID (a string, or a
  list holding only it), and `azp`, when present, equals it. `exp`,
  `nbf` and `iat` hold within 60 seconds of skew, and the nonce's hash equals
  the flow's, compared in constant time.

### What could go wrong, and what stops it

| Threat | What stops it | Step |
| --- | --- | --- |
| **Replay** of a callback, a code or an ID token | The flow is deleted when it is read, so a second callback finds nothing. The provider accepts a code once. The ID token's nonce must match the flow that started it. The flow lasts 10 minutes and never survives a restart. | O3 |
| **Open redirect** through the page to return to | Only a path to one of the dashboard's pages is kept: it must start with a single `/`, carry no `\` or control character, and resolve to the dashboard's own origin. Anything else returns to `/`. Checked at login and again at the callback. | O3 |
| **Session fixation** and login CSRF | The callback needs the flow cookie set by the same browser's login, and its state must match. A successful callback ends any session the request carried and opens a new one with a fresh 256-bit token. | O3 |
| **Cookie scope** | `__Host-` cookies are bound to the host name, not the port. The dashboard's host name serves only the front, on one port, so no other service there can read or set them; `doctor` checks it. | O6 |
| **Spoofed front headers** | The `auth` listener reads only the session cookie, never `X-Jig-Viewer` or a front secret (`server/auth.ts`). The front passes only the headers it lists, drops a browser's own copies of identity headers, and sends `/auth/*` and session requests without its own identity. A request never carries both identities. | O3, O5 |
| **Issuer mix-up** | One issuer per Hub. Discovery's `issuer`, the token's `iss` and the response's `iss` parameter, when present, must equal the configured issuer exactly. The person's name includes the issuer, so two issuers can never share a person. | O2 |
| **Key rotation** | A token with an unknown `kid` causes at most one fresh fetch of the key set per minute; a newly published key is then accepted, and a `kid` still unknown is refused. Keys come only from the discovered `jwks_uri`, and the cache has a bounded lifetime, so a key the provider removed stops being trusted. | O2 |
| **Unknown person** (a valid sign-in, no access) | No session is opened. No viewer record or grant is created. The refusal page shows the person's `oidc:` name with the email and display name the provider verified. The administrator grants by the subject seen at the provider (`allow` by subject), never by a name a person sent. `viewers` shows the email and display name of each OIDC person's last sign-in; besides the groups kept with each session, that is all the Hub keeps from the provider. | O3, O4 |
| **A revoked person** signing in again | `revoke viewer` ends every session and token at once and marks the person revoked, also a person with group access only. `admitSession` refuses a revoked person in the same step, whatever their groups; only `allow` lifts it. | O4, O6 |
| **A removed group**, or a person deactivated at the provider | The group part comes from the groups verified at sign-in and ends with the session, at most 12 hours later, for its tokens too; the next sign-in finds the group gone. A per-person grant does not follow the provider: a person deactivated there cannot sign in again, but a token already issued keeps its per-person part until its own end, at most 24 hours. A narrowed mapping applies at the first request after the Hub starts with it. For an immediate end, `revoke viewer`. | O4, O6 |
| **Two names for one person** | In `both`, a front grant is meant for the owner. `doctor` names everyone with a front grant and warns when there is more than one, because the Hub does not know who the owner is, and taking a person's access away means revoking every name they hold. | O6 |
| **Sign-out** | `POST /auth/logout` ends this session and `POST /auth/logout-all` every session of the person and every token made from the person's sessions (each token names its session); each is behind the CSRF check and clears the cookie. The provider's own session is not ended, so the next sign-in may ask for no password; the page says so. | live, O3, O5 |
| **Denial of sign-in** | The front limits sign-in requests per person of the private network. The Hub caps open flows in total (1,000) and per flow cookie (5), before it asks the provider for anything, and serves the two routes in places of their own, so they never take one from a signed-in person. Provider calls have their own breaker key and budget share, and refused codes never open the breaker. | O3, O5 |

Also held: the client secret and the session token never reach a log, a
record or the page; `/auth/*` answers carry `Cache-Control: no-store` and
`Referrer-Policy: no-referrer`; names from the provider are shown as text;
merging still needs the person's own GitHub sign-in in the browser
([ADR-0019](../docs/adr/ADR-0019-the-dashboard-page-answers-as-the-person.md)).

### What stays out of the first delivery

- A public address, and the `hub` mode without a front: #5046.
- GitHub OAuth as a sign-in provider (the waves below put it first). The page's
  GitHub sign-in stays what it is: a token for merging.
- Several issuers, SAML and SCIM, ending the provider's own session at
  sign-out, and refresh tokens (the Hub asks for no `offline_access`): none
  is planned; each waits for a team that needs it, as in [Left out](#left-out).
- Host self-enrollment, contributor mode and `fleetScope: owned` for signed-in
  people (Waves 1, 3 and 4).
- The externally anchored authorization ledger of Wave 2. On the hosted Hub, a
  session, a grant and a revocation are decisions of the directory written
  through the recovery log
  ([ADR-0016 v1.13](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-20--the-recovery-log-is-a-sqlite-file-by-default-v113)).
  Restoring the database cannot bring back a revoked session or grant; a
  snapshot of the whole disk could, and v1.13 rules that a Hub is never
  started from one.

### Where the design's parts live now

| The sections below say | The hosted Hub has |
| --- | --- |
| `plugin/hub/core/` | `packages/hub/src/core/` |
| `plugin/hub/storage/schema.ts`, `hub_human_sessions` | `packages/hub/src/storage/`; a session is a `viewer-session` credential (`storage/viewers.ts`) |
| `plugin/hub/core/feed-grants.ts`, `hub_viewer_grants` | `packages/hub/src/core/viewer/` and `packages/hub/src/adapters/viewer/recovered-directory.ts` |
| `plugin/hub/core/serving.ts`, the `"auth"` listener | `packages/hub/src/server/` (`auth.ts`, `routes.ts`) |
| `OutboundPort.idpRequest` | `packages/hub/src/core/governed-call.ts` with the checks of `packages/hub/src/push/egress.ts` |
| `jig hub revoke-viewer`, `allow-viewer` | `revoke viewer` and `allow` in `packages/hub/src/program/administration-cli.ts` |
| `plugin/shared/records/registry-hub.ts` | The Hub's storage schema in `packages/hub/src/storage/` |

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
- **Immutable viewer identity keys.** Viewer identities used as primary keys in
  `hub_viewer_grants.viewer`, `hub_human_sessions.viewer`,
  `hub_enrollments.owner_viewer`, and `hub_enrollment_audit.actor` never rely
  on mutable usernames:
  - GitHub OAuth keys viewers by immutable numeric GitHub user ID:
    `github:<numeric-id>` (storing `forgeLogin` as refreshed metadata).
  - OIDC keys viewers by issuer-bound subject digest:
    `oidc:<sha256(iss + "\0" + sub)>` so subjects from different issuers can
    never collide.
  - Private-network fronts normalize into a reserved `front:` namespace
    (`front:<trimmed lower-case identity>` in `feed-grants.ts`), disjoint from
    `github:` and `oidc:`. A front header identity starting `github:` or
    `oidc:` is rejected as malformed, and an upgrade migration prefixes
    existing `hub_viewer_grants.viewer` rows and `hub_enrollment_audit.actor`
    values with `front:` so no front identity can collide with an OAuth
    principal.
- **Core port contract.** Every method returns a typed failure-as-value
  `Outcome` (`plugin/shared/outcome.ts`,
  [ADR-0012](../docs/adr/ADR-0012-failures-as-values.md)):

```ts
export type AuthProviderKind = "github-oauth" | "oidc";

export interface AuthenticatedPrincipal {
  /** Immutable normalized viewer key: `github:<numeric-id>` or `oidc:<sha256(iss + "\0" + sub)>`. */
  readonly viewer: string;
  readonly provider: AuthProviderKind;
  readonly displayName: string;
  /** Verified numeric GitHub user ID when known (always set for GitHub OAuth). */
  readonly forgeUserId: number | null;
  /** Verified forge login when known (refreshed metadata, never the primary key). */
  readonly forgeLogin: string | null;
  /** Verified values from `auth.oidc.group_claim` (OIDC only; empty for GitHub OAuth). */
  readonly groups: readonly string[];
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
  /** Builds the provider redirect URL with PKCE challenge, state, and optional OIDC nonce. */
  startFlow(
    context: UnitContext,
    input: {
      readonly state: string;
      readonly nonce?: string;
      readonly codeChallenge: string;
      readonly redirectUri: string;
    },
  ): Promise<Outcome<{ readonly authorizationUrl: string }>>;
  /**
   * Exchanges the callback code, verifies identity and resolves live grants;
   * discards upstream user tokens before returning.
   */
  completeFlow(
    context: UnitContext,
    input: {
      readonly code: string;
      readonly codeVerifier: string;
      readonly expectedNonceHash?: string;
      readonly redirectUri: string;
    },
  ): Promise<Outcome<AuthenticatedPrincipal>>;
  /** Re-verifies current repository grants for an active session without stored user tokens. */
  reverifyGrants?(
    context: UnitContext,
    principal: Pick<
      AuthenticatedPrincipal,
      "viewer" | "forgeUserId" | "forgeLogin" | "groups"
    >,
  ): Promise<
    Outcome<
      Pick<
        AuthenticatedPrincipal,
        "forgeLogin" | "groups" | "readRepositories" | "writeRepositories" | "fleetAdmin" | "verifiedAt"
      >
    >
  >;
}
```

#### Core port extensions required for serving and outbound IdP calls

- **`ServingPort` (`plugin/hub/core/serving.ts`) and 4th `"auth"` listener.**
  - Add `"auth"` to `ListenerName` (`"host" | "webhook" | "feed" | "auth"`), so
    `auth.mode: both` runs the front-authenticated `"feed"` socket and the
    cookie-authenticated `"auth"` loopback listener as structurally separate
    listeners with zero header-trust overlap.
  - Extend `HubRequest` with optional fields populated only on the `"auth"`
    listener: `cookies?: Readonly<Record<string, string>>`,
    `origin?: string | null`, `secFetchSite?: string | null`, and
    `csrfHeader?: string | null`.
  - Extend `HubResponse` with optional `setCookies?: readonly string[]` so
    `/auth/callback` and `/auth/logout` emit multiple `Set-Cookie` headers
    (for example, setting `__Host-jig_session` and clearing `__Host-jig_flow`
    in one response) without colliding in the single-value `headers` map.
- **`OutboundPort` (`plugin/hub/core/outbound.ts`) for IdP HTTP calls.**
  Existing `OutboundPort` supports only relative paths and JSON bodies for
  `"github" | "linear" | "jira"` with adapter-injected installation credentials.
  Add an ADR-0021-governed `idpRequest` method on `OutboundPort` (recording
  cost under system `"idp"` in the outbound ledger) that supports:
  - strict HTTPS-only URLs against an explicit origin allowlist (`github.com`,
    `api.github.com`, or the configured OIDC `issuer` and its discovered
    endpoints), rejecting private, loopback, and link-local addresses and
    disabling HTTP redirects to block server-side request forgery;
  - `application/x-www-form-urlencoded` and `application/json` request bodies;
  - an explicit per-call `Authorization` header (for one-shot OAuth code
    exchange and `GET /user`) that is never logged, cached, or persisted.

#### Sessions, cookies, CSRF, logout and revocation

All browser auth state lives in the hub's `directory` partition in Drizzle
SQLite (`plugin/hub/storage/schema.ts`), registered in
`plugin/shared/records/registry-hub.ts`, so both `bun:sqlite` and Durable
Object SQLite share one schema and one contract suite. Neither
`hub_auth_flows` nor `hub_human_sessions` is included in
`plugin/hub/process/backup.ts`'s `BACKED_UP` table list: browser sessions are
ephemeral and must never be exported into enrollment backups or resurrected
across restores. Authorization facts that outlive a session are durable instead:
`hub_viewer_revocations`, `hub_host_revocations`, `hub_verified_identities`,
`hub_auth_generations`, and `hub_auth_ledger` are included in `BACKED_UP`, and
the [authorization ledger](../GLOSSARY.md#authorization-ledger) below keeps a
point-in-time backup from reverting them.

- **Key derivation outside SQLite.** Sealing [PKCE](../GLOSSARY.md#pkce) (Proof
  Key for Code Exchange) verifiers and computing CSRF tokens derive
  domain-separated subkeys via [HKDF](../GLOSSARY.md) from a dedicated 32-byte
  hub auth secret (`auth.secret_file`, mode `0600`, owned by the hub user on
  the process adapter; an encrypted platform secret on the Cloudflare adapter),
  kept strictly outside SQLite and outside `hub_identity`.
- **`hub_auth_flows` (short-lived login state).** Stores `flow_id_hash`
  (SHA-256 of the cookie value), `provider`, `state_hash`, `nonce_hash`
  (nullable for GitHub OAuth), `pkce_verifier_sealed` (encrypted with
  [AES-GCM](../GLOSSARY.md) under the HKDF flow-sealing subkey), `return_to`,
  optional `join_code`, `created_at` and `expires_at` (10-minute lifetime).
  Bound to a browser cookie `__Host-jig_flow` (`HttpOnly`, `Secure`,
  `SameSite=Lax`, `Path=/`).
  - `return_to` validation rejects any path that does not start with `/`,
    starts with `//` or `/\`, contains control characters, or whose
    `new URL(returnTo, auth.public_url).origin` differs from `auth.public_url`'s
    origin.
  - On callback, the hub atomically deletes and returns the `hub_auth_flows`
    row *before* calling `completeFlow`, preventing concurrent callback replay
    and login [CSRF](../GLOSSARY.md#csrf) (cross-site request forgery).
- **`hub_human_sessions` (server-side opaque sessions).** Stores only a SHA-256
  hash of the random 256-bit session token (`session_hash`), `viewer`,
  `provider`, `display_name`, `grant_revision`, `issued_at`, `last_seen_at`,
  `verified_at`, `expires_at`, and `revoked_at`. Raw session tokens never
  touch storage or logs. Verified identity claims that authorization depends on
  are not session state and live in `hub_verified_identities` instead.
  - **Session fixation prevention:** `/auth/callback` always revokes any
    existing `__Host-jig_session` carried by the request and mints a fresh
    256-bit session token after authentication succeeds.
- **`hub_verified_identities` (durable verified identity).** Stores `viewer`
  (primary key), `provider`, `forge_user_id`, `forge_login`, `groups_sealed`
  (the verified values from `auth.oidc.group_claim`, encrypted with AES-GCM
  under an HKDF claims-sealing subkey derived from `auth.secret_file`),
  `orgs_sealed` (the verified `auth.github.allowed_orgs` memberships, sealed
  with the same subkey), and one timestamp for each independently verified
  fact: `repos_verified_at` (GitHub OAuth repository permissions),
  `orgs_verified_at` (`orgs_sealed`), and `oidc_verified_at` (OIDC assertion
  claims); it holds no user token or session identifier and is exported in
  `BACKED_UP`. `reverifyGrants` and `reconcileOwnedHosts` read it, never
  `hub_human_sessions`, so a restore preserves the verified identity inputs
  a retained owned host needs without a new browser sign-in. A missing row
  fails closed. A row whose `repos_verified_at` is older than
  `auth.reverify_interval`, whose `orgs_verified_at` is older than
  `auth.github.max_org_age` (default 12 hours, never longer than
  `auth.oidc.max_session_age`), or whose `oidc_verified_at` is older than
  `auth.oidc.max_assertion_age` never authorizes — owned host and watch
  credentials are suspended and `hello` refuses rotation — yet remains the
  input `reverifyGrants` and `reconcileOwnedHosts` use to run a fresh
  provider check. Each check advances only the timestamp of the fact it
  verified: a repository permission check updates `repos_verified_at`
  alone, `GET /user/orgs` updates `orgs_verified_at` alone, and a fresh
  OIDC assertion updates `oidc_verified_at` alone, so repeated repository
  checks never extend organization membership or OIDC assertion freshness;
  a confirmed fact resumes the retained credentials it covers without a new
  browser sign-in.
- **`hub_auth_generations` and `hub_auth_ledger` (ordered, externally
  anchored authorization state).** `hub_auth_generations` holds the monotonic
  `auth_generation`, the highest generation applied contiguously to the
  directory, and `hub_auth_ledger` is append-only (`generation`, `kind`:
  `viewer-revoked`, `host-revoked`, `grant-narrowed`,
  `identity-changed`; `subject`, `detail`, `recorded_at`). One hub writer
  serializes generation allocation and authorization changes: it allocates
  `generation` one past the highest ledger generation only while
  `auth_generation` equals that highest generation (every earlier
  generation is applied), appends the entry to the external ledger and
  waits for its durable acknowledgement, and only then commits the SQLite
  transaction that applies the entry, advances `auth_generation` to that
  generation, and writes the fences — a write-ahead order, never the
  reverse. A crash between the ledger acknowledgement and the SQLite commit
  leaves the ledger ahead, and startup replays the missing entry; a lost
  acknowledgement or a failed SQLite commit leaves that generation
  unreconciled even when the operation was reported failed, so the writer
  fences every further generation allocation, authorization change, and
  `/auth/*`, `/feed`, or `/v1/*` request (failing closed with `503
  hub-auth-restore-pending`) until it has reconciled every generation from
  `auth_generation + 1` through the anchor's highest generation, in order
  and idempotently, applying each durable entry and advancing
  `auth_generation` one generation at a time. An operation whose ledger
  append fails or is unacknowledged or whose SQLite commit fails changes
  no credential, grant, or directory row itself, and no later operation
  can commit past its generation or apply an entry reported as failed
  without that reconciliation, so startup never sees matching highest
  generations over an unapplied entry.
  - **Anchoring outside restores and machine loss.** The ledger lives in
    `auth.ledger_anchor`: an append-only store administered separately from
    the hub machine, never copied by `jig hub backup`, never part of the
    documented disaster-recovery restore set, and never restored with the
    hub machine. The hub writes each entry as a new immutable generation
    object with an exclusive conditional create, so an older generation or a
    restored copy can never overwrite a newer one; on the process adapter
    the anchor is a `0700` directory (private and traversable by its owner)
    on that separately administered storage holding immutable `0600`
    generation entry files, and on the Cloudflare adapter it is platform
    durable storage with versioned, non-restorable objects outside the
    partitions' point-in-time restore. The anchor's highest generation is
    the authority: after any restore or machine loss, startup reads it,
    compares it with the restored `auth_generation`, and replays every
    generation from `auth_generation + 1` through the highest, in order
    and idempotently, into the directory partition (revoking restored
    sessions, host and watch credentials, and narrower grants) before
    serving any `/auth/*`, `/feed`, or `/v1/*` request; a missing,
    unreadable, or unreachable anchor, an anchor behind the restored
    database, or a non-contiguous generation sequence fails closed
    (`503 hub-auth-restore-pending`) until an operator reconciles it with
    `jig hub reconcile-auth`. A backup taken before `revoke-viewer`
    therefore replays the fence and cannot reinstate the revoked viewer or
    their host and watch credentials, even when the database and the hub
    machine are both restored.
  - **First-start initialization in `front` deployments.** An existing
    `auth.mode: front` deployment has no anchor when it upgrades because
    the anchor is new in Wave 2. On startup with no anchor, the hub
    initializes one only if the directory partition holds no
    `auth_initialized` marker, no `hub_auth_ledger` row, no
    `hub_viewer_revocations` row, and no `hub_human_sessions` row: it
    conditionally creates the anchor at generation `0` with the same
    exclusive conditional create (a concurrent initializer loses the
    create and reads the winner's anchor), records `ledger-initialized` in
    `hub_enrollment_audit`, and commits the `auth_initialized` marker
    (exported in `BACKED_UP`) before serving `/feed` or `/v1/*`, so the
    front listeners continue unchanged with zero configuration and
    `auth.mode: front` passes unchanged. Once the `auth_initialized`
    marker is set, a missing anchor is never reinitialized: it fails
    closed as above, so deleting the anchor cannot reset an initialized
    hub, and an enrollment backup taken before initialization cannot
    reinstate access because no revocation or identity change predates it.
- **`hub_viewer_revocations` (durable viewer fence).** Stores `viewer`
  (primary key), `revoked_at`, and `grant_revision`; unlike sessions it is
  exported with enrollment backups, and its revocation is appended to the
  externally anchored ledger so a restore taken before it replays the fence
  and cannot lift it. The fence is checked atomically at `/auth/login`,
  `/auth/callback`, `approveJoin`, and `redeemJoin`, and cleared only by the
  audited administrator `jig hub allow-viewer <viewer>`.
- **Session cookie and response hardening.** Set
  `__Host-jig_session=<token>; HttpOnly; Secure; SameSite=Lax; Path=/`. The
  `__Host-` prefix forces [TLS](../GLOSSARY.md#tls) (Transport Layer Security),
  forbids `Domain` attributes (preventing sibling-subdomain cookie injection),
  and pins `Path=/`. Every `/auth/*` and `/feed` response sets
  `Cache-Control: no-store` and emits no permissive cross-origin resource
  sharing headers. Idle timeout defaults to 12 hours (sliding on activity) with
  a 7-day hard absolute cap.
- **CSRF protection on state-changing routes.** Every `POST` under `/auth/`
  (`POST /auth/logout`, `POST /auth/logout-all`, `POST /auth/enroll/approve`,
  `POST /auth/enroll/deny`, `POST /auth/hosts/revoke`) requires both:
  1. **Origin check:** if an `Origin` header is present, it must match
     `auth.public_url`'s origin exactly (including rejecting `Origin: null`)
     regardless of `Sec-Fetch-Site`; only when `Origin` is absent may
     `Sec-Fetch-Site: same-origin` satisfy the check, and requests with neither
     are rejected;
  2. **Synchronizer token:** a per-session token derived via keyed-hash message
     authentication code (HMAC-SHA256) from `session_hash` and the HKDF CSRF
     subkey, submitted in the form body or `X-Jig-Csrf` header and compared in
     constant time.
- **Unauthenticated flow routes.** Only `GET /auth/login` and
  `GET /auth/callback` are served without a session cookie, and both are
  rate-limited. `GET /auth/login` creates the `hub_auth_flows` row and sets
  the `__Host-jig_flow` cookie with fresh random state, a PKCE verifier and
  challenge, and (for OIDC) a nonce before redirecting to the provider.
  `GET /auth/callback` requires that cookie and validates its flow state,
  PKCE verifier, and (for OIDC) nonce against the stored row before acting.
  Every other `/auth/*` path (`/auth/me`, `/auth/logout`, `/auth/logout-all`,
  `/auth/enroll*`, `/auth/hosts*`) requires a valid `__Host-jig_session`
  cookie, with the CSRF token on `POST`. `/auth/callback` revokes any
  presented `__Host-jig_session` and mints a fresh session after the flow
  succeeds.
- **Permission re-verification and host reconciliation.** Sessions and
  `hub_verified_identities` carry per-fact verification timestamps. When a
  session exceeds `auth.reverify_interval` (default 15 minutes) or a policy
  update bumps grants, the hub calls `reverifyGrants`. Independently of any
  browser session, the hub also runs `reconcileOwnedHosts` on a schedule at
  least every `auth.reverify_interval` (and before any owned host's
  `hello`), so a contributor who let their session expire or logged out still
  has owned hosts narrowed or revoked when live access is withdrawn.
  `reverifyGrants` and `reconcileOwnedHosts` read durable state
  (`hub_verified_identities`, `hub_viewer_grants`, and the served queue
  configuration), never `hub_human_sessions`. Each timestamp governs only
  the fact it verifies: a stale `repos_verified_at` or `oidc_verified_at`
  denies authorization but still starts a fresh provider check
  (`reverifyGrants` never requires a fresh timestamp to refresh), and a
  stale organization membership is bound to a fresh sign-in below:
  - For GitHub OAuth, the hub re-checks each served repository's collaborator
    permission using the hub's own GitHub App installation token (`Metadata:
    read`), never needing a stored user token, and advances
    `repos_verified_at` alone; repeated repository checks never advance
    `orgs_verified_at` or `oidc_verified_at`.
  - When `auth.github.allowed_orgs` is set, verified organization
    membership (`orgs_sealed` and `orgs_verified_at`) is a durable identity
    input bounded by `auth.github.max_org_age` (default 12 hours, never
    longer than `auth.oidc.max_session_age`): an older verification
    suspends the viewer's owned host and watch credentials (and `hello`
    refuses rotation) until the contributor signs in again, when
    `GET /user/orgs` re-establishes it and advances `orgs_verified_at`
    alone — so a contributor removed from an allowed organization cannot
    keep an owned host on a repository collaborator permission after their
    last sign-in, however often repository permissions are re-checked.
  - For OIDC, the hub decrypts `groups_sealed` from
    `hub_verified_identities` and re-evaluates configured `group_grants`
    against those stored, verified group values (passed to
    `reverifyGrants` in `principal.groups`), and, where `forge_login_claim`
    is mapped, checks the GitHub App collaborator permission. Host
    authorization is bounded by the last verified IdP assertion:
    `hub_verified_identities.oidc_verified_at` must stay within
    `auth.oidc.max_assertion_age` (default 12 hours, never longer than
    `auth.oidc.max_session_age`), and an older assertion fails closed —
    `reconcileOwnedHosts` suspends the viewer's owned host and watch
    credentials (and `hello` refuses rotation) until the contributor signs
    in again with a fresh assertion or an IdP-side revocation check confirms
    the assertion, so a host cannot keep rotating credentials without fresh
    IdP evidence. A fresh sign-in by the same verified viewer, with no
    `hub_viewer_revocations` fence and no explicit host revocation, advances
    `oidc_verified_at` (and `orgs_verified_at` when `/user/orgs` runs) and
    resumes the retained host and watch credentials without re-enrollment or
    new sealed credentials. Revoking a user at the IdP takes effect at the
    next forced re-sign-in (`auth.oidc.max_session_age`, default 12 hours),
    at `auth.oidc.max_assertion_age`, or immediately via
    `jig hub revoke-viewer`.
  - If a contributor has lost repository access, had verified `write`
    permission downgraded to `read`, or lost a configured queue grant, the
    hub narrows or clears their grant in `hub_viewer_grants`, advances
    `grant_revision` ([grant revision](../GLOSSARY.md#grant-revision)),
    emits a [scope invalidation](../GLOSSARY.md#scope-invalidation) on
    `/feed`, and reconciles every host where `owner_viewer === viewer`.
    Each such host's enrolled `HostScope` narrows both components: its
    repositories to those where `ownerViewer` still holds verified `write`
    permission, and its `queues` to those permitted by configured queue
    grants (`auth.scope.queues` and served queues), separately from the
    viewer's `/feed` read grant and re-evaluated on every queue-only policy
    change as well (out-of-scope targets return `403 outside-scope`).
    `host-routes.ts` authorizes host queue targets from that narrowed
    `HostScope.queues`, never from static settings alone. Downgrading
    `write` to `read` narrows the repositories, removing a queue grant
    narrows the queues even while every repository write permission remains,
    and revoking the last verified `write` repository revokes its host and
    watch credentials (audited in `hub_enrollment_audit`). `hello` refuses
    credential rotation for an owned host whose enrolled scope the owner's
    current verified `write` repositories and configured queue grants no
    longer cover until that reconciliation or revocation completes.
  - If upstream re-verification fails transiently, self-enrollment fails closed
    immediately; active `/feed` reads stay within a short grace window (default
    5 minutes) marked stale before requiring re-sign-in.
- **Logout and revocation.**
  - `POST /auth/logout` sets `revoked_at` on the current session and clears
    `__Host-jig_session`.
  - `POST /auth/logout-all` revokes every active session for the signed-in
    viewer.
  - `jig hub revoke-viewer <viewer>` revokes every active session for
    `<viewer>`, advances `grant_revision`, revokes every host owned by
    `<viewer>` (its host and watch credentials), persists a viewer fence in
    `hub_viewer_revocations` (`viewer`, `revoked_at`, `grant_revision`) with
    its anchored ledger entry, invalidates every approved,
    unconsumed join and in-flight flow for `<viewer>`, and records
    `viewer-revoked` in `hub_enrollment_audit`.
    `/auth/login`, `/auth/callback`, `approveJoin`, and `redeemJoin` check
    the fence atomically, so a revoked viewer can neither sign in again nor
    create a host from a pending grant. `jig hub allow-viewer <viewer>`
    (administrator only) clears the fence and records `viewer-reenabled` in
    `hub_enrollment_audit`.

#### Provider 1: GitHub OAuth (first, zero-IdP teams)

GitHub OAuth ships first so any team hosting repositories on GitHub can enable
human sign-in and host self-enrollment without deploying a separate enterprise
IdP:

- **Dedicated OAuth client with minimal scopes.** Configured under
  `auth.github` with `client_id` and `client_secret_file` (mode `0600`, hub
  user only, or encrypted platform secret on Cloudflare). Uses the
  authorization code flow with PKCE and `state` bound to `__Host-jig_flow`
  (GitHub OAuth does not support OIDC `nonce`). Requests only minimal identity
  scopes (`read:user`, plus `read:org` when organization membership filtering
  is configured) — never `repo` or any write scope.
- **Startup precondition.** Because a `read:user`/`read:org` OAuth user token
  cannot inspect collaborator permissions on private repositories, `auth.github`
  requires `webhooks.github.app` (the hub's existing read-only GitHub App) and
  startup fails closed when `webhooks.github.app` is absent.
- **Identity and live repository permission verification.**
  1. During `completeFlow`, the hub exchanges the authorization code for a
     short-lived user token via `OutboundPort.idpRequest`, calls `GET /user` to
     read the immutable numeric `id` and current `login` (checking
     [Enterprise Managed User](../GLOSSARY.md#enterprise-managed-user) login
     compatibility) and, when `auth.github.allowed_orgs` is set, calls
     `GET /user/orgs` to confirm organization membership and records the
     confirmed orgs in `hub_verified_identities.orgs_sealed` with
     `orgs_verified_at` alone.
  2. The hub immediately discards the user access token from memory — it is
     never written to SQLite, cookies, logs, spans, or host replies.
  3. Using the hub's own read-only GitHub App installation token (`Metadata:
     read`, granted to every GitHub App installation with zero new permissions),
     the hub queries `GET /repos/{owner}/{repo}/collaborators/{login}/permission`
     for each served repository, verifying `response.user.id === authenticatedUserId`
     (eliminating handle-rename race spoofing), reading the base
     `permission` field (`admin`, `write`, `read`, `none`, where GitHub maps
     custom `maintain` into `write` and `triage` into `read`), and advancing
     `repos_verified_at` alone.
- **Read vs. write permission split.**
  - `/feed` read access grants served repositories where the user holds at
    least `auth.github.feed_min_permission` (`write` by default; `read` when a
    team wants read-only collaborators to watch the dashboard).
  - Host self-enrollment always requires verified `write` or `admin` base
    permission on every requested repository; `read` and `none` are refused.

#### Provider 2: OpenID Connect (OIDC, second, enterprise IdPs)

OIDC ships second for organizations that centralize access and offboarding in
Okta, Microsoft Entra ID, Google Workspace, Keycloak, or another
standards-compliant [IdP](../GLOSSARY.md#idp):

- **Portable discovery and JWKS verification.** Configured under `auth.oidc`
  with HTTPS `issuer`, `client_id`, optional `client_secret_file` (when using a
  confidential client), `scopes` (default `["openid", "profile", "email"]`,
  plus groups scope when configured), and `redirect_uri`. On startup and cache
  expiry, the hub fetches `<issuer>/.well-known/openid-configuration` and its
  `jwks_uri` via `OutboundPort.idpRequest` (HTTPS only, non-private addresses
  only, redirects disabled), caching discovery and
  [JWKS](../GLOSSARY.md#jwks) (JSON Web Key Set) keys in the directory
  partition with bounded expiry and rate-limited key-rotation refetch on
  unknown `kid`.
- **Strict ID token verification.** Uses Web Crypto (`crypto.subtle.verify`) to
  verify the [JWT](../GLOSSARY.md#jwt) (JSON Web Token) signature (`RS256` or
  `ES256`; `none` and symmetric algorithms refused), exact `iss`, exact `aud`
  (and `azp` when multiple audiences appear), `exp` and `nbf` with bounded
  clock skew (60 seconds), `sha256(claims.nonce)` matching `expectedNonceHash`
  in constant time, and `email_verified: true` whenever email is mapped.
- **Claims mapping and repository grant resolution.** Maps verified IdP claims
  to repository grants strictly via hub settings (fail closed: unmapped users
  or groups receive zero repositories):
  - `auth.oidc.group_claim` (for example, `groups`) paired with
    `auth.oidc.group_grants`: maps IdP group names or IDs to served repository
    slugs (or `"all"` for explicit organization-wide teams) and optional
    `fleet_admin: true` for platform operators.
  - Mandatory forge-login verification (`auth.oidc.forge_login_claim`): live
    forge write access is a precondition of self-enrollment, so enabling
    `enrollment.self_enroll.enabled` with OIDC requires
    `auth.oidc.forge_login_claim` to be configured at startup (fail closed).
    Self-enrollment reads the contributor's GitHub login from the verified ID
    token claim and confirms live `write` or `admin` permission on every
    requested repository via the hub's GitHub App installation token before
    approving or redeeming a join grant; a principal without that verified
    claim or permission cannot self-enroll.

#### Coexistence with private-network fronts

Hub settings add an optional `auth` section whose `mode` defaults to `front`,
preserving existing deployments with zero configuration changes:

| `auth.mode` | Active viewer listener(s) | Accepted viewer sources | Typical deployment |
| --- | --- | --- | --- |
| `front` (default) | `"feed"` only (Unix socket or loopback + `x-jig-front-secret`) | Private-network front header (`Tailscale-User-Login`, `X-Jig-Viewer`, or validated Cloudflare Access JWT) | Solo developer or small team on a private overlay network |
| `hub` | `"auth"` only (loopback behind TLS reverse proxy or Cloudflare edge) | Verified `__Host-jig_session` cookie issued by `HumanAuthPort` (GitHub OAuth or OIDC) | Multi-contributor team without a shared private-network front |
| `both` | Both `"feed"` (front socket) and `"auth"` (loopback behind TLS proxy) kept structurally separate | Front headers on `"feed"` only; verified `__Host-jig_session` cookie on `"auth"` only | Teams migrating from a private-network front or combining operator tailnet access with contributor browser single sign-on |

Strict header-trust isolation holds in every mode:

- The `"feed"` listener is the only listener that reads front identity headers.
- The `"auth"` listener never reads `Tailscale-User-Login`, `X-Jig-Viewer`, or
  `Tailscale-App-Capabilities`; identity comes strictly from
  `__Host-jig_session`.
- Both listeners normalize into one `AuthenticatedViewer` object (`viewer`,
  `repositories`, `fleetScope`, `grantRevision`, `grantExpiresAtMs`) before
  calling any `/feed` handler.
- On startup, `syncViewerGrants` (`plugin/hub/storage/feed.ts`) scopes its diff
  and deletion strictly to rows with `source = 'settings'`, so dynamic
  `github-oauth` and `oidc` grant rows persist across hub restarts, and
  `feedRoute` reads live grants from storage rather than an immutable startup
  snapshot.

### IdP-verified host self-enrollment

**Invariant.** A contributor with verified write access to a repository can
enroll their own workstation without waiting on a hub administrator, while
preserving every cryptographic guarantee of manual enrollment: pinned hub
identity, host-key-sealed credentials, narrow `HostScope`, collision-proof host
ownership, 90-day rotation, instant revocation, and full auditability.

Manual enrollment (`jig hub approve <code>`) remains available and is the only
mode enabled by default (`enrollment.self_enroll.enabled: false`). When a team
enables self-enrollment:

```mermaid
sequenceDiagram
  participant L as Contributor Laptop
  participant H as Hub (/v1 and /auth)
  participant I as GitHub OAuth / OIDC IdP

  L->>H: POST /v1/join (machineId, user, encryptionPublicKey, signingPublicKey, requested HostScope)
  H-->>L: code, pollToken, verificationUrl, expiresAtMs (signed by pinned hub key)
  Note over L: Verify signature against pinned fingerprint; print code and BOTH key fingerprints
  L->>H: GET /auth/enroll (contributor opens verificationUrl)
  H->>I: Redirect (PKCE + state + optional OIDC nonce)
  I-->>H: Callback with verified immutable viewer ID
  H-->>L: Confirmation screen (enter 8-char code; inspect host, user, address, signing & encryption key fingerprints, verified scope, pinned hub fingerprint)
  L->>H: POST /auth/enroll/approve (CSRF token + typed code + both confirmed key fingerprints)
  Note over H: Fresh live write-access check, atomic cap check, sign JoinGrant + single-use redeemChallenge with ownerViewer + ownerEligible=false
  L->>H: POST /v1/join-status (pollToken)
  H-->>L: Signed JoinGrant + redeemChallenge
  L->>H: POST /v1/join-redeem (JoinGrant + host Ed25519 signature over grant & challenge under current recoveryEpoch)
  Note over H: Verify recoveryEpoch & host signature, re-run live write-access, queue-grant & cap checks, conflict guard, audit
  H-->>L: Sealed host credential (host ID bound to ownerViewer)
  Note over L: Verify hub Ed25519 signature against pinned fingerprint, save credentials
```

- **Reuses `plugin/hub/core/host-enrollment.ts` directly.** `startJoin`,
  `pollJoin`, and `useJoin` keep the 8-character `JOIN_CODE`, 10-minute expiry
  (`JOIN_MS`), 5-failure lockout, per-address admission limit (`admitJoin`),
  ephemeral public-key credential sealing (`sealCredentials`), and pinned
  Ed25519 hub fingerprint verification.
- **Pinned hub identity bootstrap.** Self-enrollment keeps the existing
  authenticated bootstrap of [plugin/hub/README.md](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/README.md):
  `jig hub join` requires the hub fingerprint obtained independently over a
  trusted channel (`--fingerprint`) and verifies every join response's Ed25519
  signature against that pinned fingerprint before printing the
  `verificationUrl` or redeeming the grant; a join reply, verification page,
  or callback signed by any other key is refused. A fingerprint or
  verification URL supplied only by the endpoint being authenticated never
  establishes hub identity by comparison through that endpoint's own flow.
- **Defeating device-code phishing.** Because the hub's public fingerprint is
  known to every contributor, confirming the hub fingerprint alone would not
  stop an attacker from starting `POST /v1/join` and tricking a victim into
  clicking a pre-filled approval link. Therefore:
  1. `jig hub join` prints the 8-character join code (formatted with an
     optional display hyphen, normalized by stripping hyphens and spaces on
     input against `JOIN_CODE`) together with **both** short fingerprints of
     the joining host's persistent Ed25519 `signingPublicKey` and ephemeral
     X25519 `encryptionPublicKey`, and its verification URL and hub fingerprint
     must verify against the independently pinned fingerprint.
  2. `/auth/enroll` never auto-approves or pre-confirms from a query parameter:
     the contributor must type the 8-character join code on the authenticated
     page, inspect the displayed host `name`, `user`, calling `address`, both
     host key fingerprints (`signingPublicKey` and `encryptionPublicKey`), hub
     fingerprint (matching the independently obtained pinned fingerprint), and
     requested scope, and submit explicit confirmation with a valid CSRF token.
     Redemption on `POST /v1/join-redeem` requires the host's Ed25519 signature
     over the signed `JoinGrant` and single-use challenge under the active
     [recovery epoch](../GLOSSARY.md#recovery-epoch).
- **Persistent host signing key.** The joining host's `requestEnrollment`
  (called by `jig hub join`) generates and persists a persistent Ed25519
  signing key pair before sending `POST /v1/join`, in addition to the
  ephemeral X25519 `publicKey` `sealCredentials` uses to decrypt
  hub-sealed credentials (whose private key is never retained). The host
  stores the signing private key host-locally (mode `0600`, outside backups,
  never printed or sent to the hub) and sends only the signing `publicKey` in
  `POST /v1/join`; the hub's `startJoin` never generates or holds that
  private key, and records the
  [host signing key](../GLOSSARY.md#host-signing-key) on `hub_joins`, in the
  signed `JoinGrant`, on `hub_enrollments.host_signing_public_key`, and on
  `host_revocations.host_signing_public_key`. `jig hub leave` signs
  `POST /v1/leave` with that key under `RFC 9421` and the current
  [recovery epoch](../GLOSSARY.md#recovery-epoch), and `POST /v1/leave`
  verifies the signature against the recorded signing public key. At the
  [hosted hub cutover](hosted-hub.md#changing-mode-and-recovering-authority),
  all hosts enroll afresh with a signing key and bearer-only `/v1/*` and
  bearer-only `/v1/leave` paths are retired.
- **Schema and grant propagation (`hub_joins` and `JoinGrant`).** Extend
  `hub_joins` (`plugin/hub/storage/schema.ts`) and the signed `JoinGrant`
  payload (`plugin/hub/core/host-enrollment.ts`) with `ownerViewer`,
  `enrollmentMode` (`"manual" | "self"`), and `ownerEligible` (`boolean`), so
  `useJoin` and `redeemJoin` atomically write those fields onto
  `hub_enrollments` and record the authenticated viewer as `actor` in
  `hub_enrollment_audit`.
- **Collision-proof host identity (preventing host hijack).** Self-enrolled
  hosts derive their 32-hex-character `host` ID from
  `sha256(JSON.stringify([ownerViewer, machineId, user])).slice(0, 32)` instead
  of `[machineId, user]` alone, so two contributors can never collide on a
  shared hostname or container machine ID. In addition, `redeemJoin` guards its
  upsert atomically: if a `hub_enrollments` row already exists for `host` with
  a different `owner_viewer`, `owner_eligible = 1`, or
  `enrollment_mode = "manual"`, redemption fails closed with `409 host-conflict`
  and overwrites nothing.
- **Fresh verification and atomic cap checks.** On `POST /auth/enroll/approve`,
  the hub:
  1. checks `enrollment.self_enroll.enabled === true` and any viewer allowlist;
  2. runs a **fresh live write-permission check** immediately before signing
     `JoinGrant` (never relying on cached `session.verified_at`), verifying
     that every requested repository is served by the hub and present in the
     contributor's verified `writeRepositories` (unverified repositories are
     refused fail-closed; the confirmation screen lists eligible repositories
     so the contributor can approve a narrowed scope or cancel);
  3. checks requested tracker queues (`HostScope.queues`) against served queues
     and configured queue grants;
  4. enforces `enrollment.self_enroll.max_hosts_per_viewer` (default `3`) and
     `enrollment.max_hosts` (default `60`) atomically inside `approveJoin`
     (counting active non-revoked enrollments plus unconsumed non-expired
     approved joins) and re-verifies both caps atomically inside `redeemJoin`,
     eliminating concurrent-approval time-of-check-to-time-of-use races;
  5. at `redeemJoin`, re-runs the fresh live write-permission check for
     `ownerViewer` on every requested repository (never trusting the
     approval's cached verification or the signed `JoinGrant` alone),
     re-checks the requested queues (`HostScope.queues`) against served
     queues and the viewer's current configured queue grants, and refuses
     with `403 no-write-permission` when repository access was withdrawn
     and `403 outside-scope` when a queue grant was removed after approval;
     these checks and the cap re-verification run atomically before any
     credential is sealed.
- **Lifecycle, leave, and revocation.** Credentials still expire after 90 days
  (`CREDENTIAL_MS`) with automatic 14-day rotation (`ROTATE_MS`). Add
  `POST /v1/leave` (signed with the host's persistent Ed25519 signing key
  and authenticated by its host credential) so `jig hub leave` persists a
  local retryable revocation intent (keeping the credential the call
  authenticates with), calls the hub to revoke the host, frees its
  `max_hosts_per_viewer` slot immediately, and records `host-left` in
  `hub_enrollment_audit`, and deletes local credentials only after the hub
  confirms revocation (or answers that the host is already revoked). The hub
  keeps a durable revocation tombstone (`host_revocations`: host ID, host
  signing public key, revoked_at), and `POST /v1/leave` verifies its
  signature against the recorded host signing public key even after
  revocation, so a retry after the hub committed the leave but lost its
  response reaches the leave handler and returns `200 already-revoked` rather
  than `401` before invocation — the one idempotent acknowledgement path
  (scoped to that exact enrollment generation so newer enrollments stay
  untouched). While the hub is unreachable the
  pending intent stays queued and `jig hub leave` and the dispatcher tick keep
  retrying `POST /v1/leave`; until it lands the host stays counted among
  unrevoked hosts and holds its budget slot, and an administrator reconciles
  a stuck intent with `jig hub revoke <host>` or
  `jig hub revoke --owner <viewer>`. Administrators can revoke one host
  (`jig hub revoke <host>`) or every host owned by a departing contributor
  (`jig hub revoke --owner <viewer>`), and contributors can revoke their own
  hosts from `/auth/hosts`; every revocation is audited in
  `hub_enrollment_audit`.

### Contributor-only dispatcher mode (`owner: false`, `serve[]`-only)

**Invariant.** A repository's single-writer duties (notices, dispatch label
projection, tracker board writes, steward passes, reflection findings,
`epic-accept`, progress reviews, and Reactive Remediation canonical-issue
reconciliation) belong exclusively to dedicated owner-eligible hosts holding a
hub [owner lease](../GLOSSARY.md#owner-lease). Contributor workstations run in
contributor-only mode (`owner: false`, `serve[]`-only), serving only their own
assigned work and never competing for, destabilizing, or deadlocking repository
owner leases.

#### Fleet topology

| Role | Typical host | `owner_eligible` (hub) | Machine-file setting | Duties run |
| --- | --- | --- | --- | --- |
| **Owner / steward host** | 1–3 always-on headless Linux servers enrolled by an admin (`jig hub approve`) | `true` | `repositories[].owner: true` | Holds `owner_leases` (with 5-minute lease + 60-second drain failover among owner hosts); runs notices, dispatch labels, board writes, steward, reflection findings, `epic-accept`, Reactive Remediation reconciler ([reactive-remediation.md](reactive-remediation.md)), plus team-wide pickups/drives |
| **Contributor workstation** | 20–50 engineer laptops or desktops (self-enrolled via `HumanAuthPort`) | `false` (default on self-enroll) | `mode: contributor` (or explicit `repositories[].owner: false` + `serve[]`) | Runs `pickup`, `rearm` (`drive-pr`), and `followup` strictly for items and pull requests matching its local `serve[]` identities; reads world view and change feed from the hub; coordinates through hub claims (`claims-v1`); never holds an owner lease |

#### Host-side and hub-side enforcement

- **Ergonomic `mode: contributor` machine-file setting.** Alongside existing
  per-repository `repositories[].owner: false`, `~/.jig/dispatch.yaml` gains an
  optional top-level `mode: full | contributor` (default `full`):
  - Defaults every `repositories[].owner` to `false` and refuses any repository
    entry that sets `owner: true` or `owner_release_proof` under
    `mode: contributor`.
  - Requires a non-empty `serve[]` list and filters every pickup, rearm, and
    follow-up candidate to items and pull requests whose repository, tracker,
    forge, or chat identity matches its local `serve[]` entries. Contributor
    mode replaces the factory, ready-pool, and team-wide lanes rather than
    adding served persons to them: `plugin/dispatch/lib/sources/tracker.ts`
    and `tick-observe.ts` skip candidates outside `serve[]`, so team-wide
    work is never dispatched.
  - Refuses owner-only stages (`steward`, `notify`) at config validation time
    so misconfiguration fails fast at `main`'s release `jig dispatch check`.
  - Emits `ownerClaims.repositories[]` with `{ local: false, running: false }`
    on every `hello` and skips `ownerRepositories` on `/v1/renew`.
- **End-to-end hub-side `owner_eligible` enforcement.** Self-enrolled hosts
  receive `owner_eligible = 0` in `hub_enrollments` (an admin may explicitly
  promote or demote a host via `jig hub set-owner-eligible <host> true|false`,
  audited in `hub_enrollment_audit`). `owner_eligible = 1` is enforced at every
  owner-lease boundary:
  1. **`hello` (`owner-routes.ts`) and `/v1/renew` (`claim-routes.ts`):** the
     hub refuses to grant or renew an `owner_leases` row for any host with
     `owner_eligible = 0`, marking that repository entry in `hello.ownerLeases`
     with `eligible: false`; the dispatcher suspends all owner duties for that
     repository and raises a local host need instructing the contributor to set
     `mode: contributor` or `owner: false`.
  2. **Offline release (`jig hub release-owner --to <host>`):**
     `readOwnerRecipient` (`plugin/hub/storage/enrollment.ts`) refuses any host
     with `owner_eligible = 0`, preventing an `owner_release_proof` from being
     minted for a contributor workstation.
  3. **Undo convergence (`sealOwnerUndo` in `plugin/hub/storage/owner-undos.ts`):**
     owner-release undo challenges and required acknowledgements apply strictly
     to `owner_eligible = 1` hosts (plus any explicit `designatedHost` recorded
     on the active disable), so 48 sleeping or vacationing contributor laptops
     never deadlock `jig hub release-owner --undo`.
  4. **Safe demotion (`jig hub set-owner-eligible <host> false`):** refuses
     while the host currently holds a live `owner_leases` row or is the active
     `designatedHost` of an un-undone release, requiring an explicit owner
     release/drain first.
- **Clean sleep/wake lifecycle.** When a contributor closes their laptop lid:
  - No repository owner lease is affected, so notices, labels, steward passes,
    `epic-accept`, and Reactive Remediation continue uninterrupted on headless
    owner hosts.
  - Any in-flight drive or pickup hub claim held by the laptop lapses after the
    standard 5-minute lease + 60-second drain margin (6 minutes).
  - The `silent-host` scheduled job distinguishes `owner_eligible = 1` fleet
    hosts from contributor workstations: a sleeping contributor laptop appears
    stale on its owner's dashboard without firing team-wide silent-host alerts.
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
receipts, staleness telemetry, or local file paths.

#### Extended storage and grant model

1. **`hub_enrollments` additions** (`plugin/hub/storage/schema.ts`, directory
   partition):
   - `owner_viewer: text("owner_viewer")` (nullable immutable viewer ID, for
     example `github:12345` or `oidc:<digest>`; set automatically on
     self-enrollment or assigned by an admin via `jig hub set-owner <host>
     <viewer>`; `null` for shared headless fleet hosts).
   - `owner_eligible: integer("owner_eligible").notNull().default(1)` (`1` for
     admin-approved hosts, `0` for self-enrolled contributor hosts).
   - `enrollment_mode: text("enrollment_mode").notNull().default("manual")`
     (`"manual" | "self"`).
2. **`hub_viewer_grants` additions** (`plugin/hub/storage/schema.ts`, directory
   partition):
   - `fleet_scope: text("fleet_scope").notNull().default("none")` — tri-state:
     - `"none"`: `public` repository facts only (explicit `fleet: false` on a
       static settings grant).
     - `"owned"`: `public` facts for granted repositories plus `fleet` and
       `machine` facts for hosts where `hub_enrollments.owner_viewer === viewer`
       (default for authenticated contributors via `HumanAuthPort`).
     - `"all"`: `public` facts for granted repositories plus `fleet` facts for
       every host whose enrolled scope is fully covered by the viewer's
       repository grant (preserving
       [dispatch-dashboard.md](dispatch-dashboard.md#a-front-on-a-private-network)'s
       `{fleet: true}` operator rule), plus `machine` facts for unowned fleet
       hosts (`owner_viewer === null`) and the operator's own hosts.
   - **Compatible migration for existing static grants.** Today's static
     `feed.grants` rows are `all` or repository lists with no `fleet` setting,
     and `plugin/hub/core/feed-routes.ts` serves them host details and
     receipts for covered repositories. To preserve that behaviour unchanged,
     `parseFeedGrants` in `plugin/hub/process/settings.ts` parses an absent
     `fleet` key as `"all"` and an explicit `fleet: false` as `"none"`
     (`fleet: true` remains `"all"`), and an upgrade migration sets existing
     `hub_viewer_grants` rows with `source = 'settings'` to
     `fleet_scope = "all"` before the first `syncViewerGrants`; an operator
     narrows a grant by setting `fleet: false` explicitly.
   - `grant_revision: integer("grant_revision").notNull().default(1)` —
     monotonically increasing directory-partition sequence persisted across
     restarts ([grant revision](../GLOSSARY.md#grant-revision)).
   - `source: text("source").notNull().default("settings")` (`"settings" |
     "github-oauth" | "oidc"`).

#### Three-tier visibility matrix enforced in one place

Every `/feed` operation (`hello`, `snapshot`, `changes`, `log.rows`,
`receipt.get`, `thread.get`) passes through one shared visibility filter in
`plugin/hub/core/feed-grants.ts`, `feed-fold.ts`, and `feed-routes.ts` before
serializing any response:

| Visibility class | Facts covered | `fleetScope: "none"` | `fleetScope: "owned"` (contributor) | `fleetScope: "all"` (fleet operator) |
| --- | --- | --- | --- | --- |
| `public` | Shared repo work: open PRs, queue items, public repo needs, ready-to-merge lanes, drive ledgers, pickup progress, `thread.get` public entries, repo-scoped hub health | Allowed for granted repos | Allowed for granted repos | Allowed for granted repos |
| `fleet` | Host capacity and operations: account names, slot/wall status, occupancy, load gauges, tick receipts (`receipt.get` and `receipt` report rows), `log.rows` and `thread.get` account metadata, host-local operational needs (`account-sign-in`, `account-credential-command`, `low-quota`, `state-storage`), per-host staleness (`health.feeds` `host:*` entries, `lastReportAt`) | Withheld | Allowed only for hosts where `host.ownerViewer === grant.viewer` (scoped to granted repos) | Allowed for any host whose full enrolled repo scope is covered by the grant |
| `machine` | Host-local paths and handles: local checkout paths, worktree paths, `line.needs[].workspace`/`workspaces`/`notified.workspace`, session workspace IDs, terminal attach handles | Withheld | Allowed only for hosts where `host.ownerViewer === grant.viewer` | Allowed for unowned fleet hosts (`ownerViewer === null`) and operator's own hosts; withheld for peers' personal hosts |

#### Field-level scrubbing and Relay dashboard alignment

Every `/feed` payload applies field-level visibility scrubbing so no secondary
endpoint can bypass `receipt.get` or leak peer host details:

- **`changes` (`feed-routes.ts`):** withholds `kind === "receipt"` rows
  completely when the viewer lacks `fleet` visibility on that host, and scrubs
  `fleet`/`machine` fields from `line`, `launch`, and `outcome` envelopes
  before emitting them with explicit `visibility` (`"public" | "fleet" |
  "machine"`).
- **`snapshot` and `changes` `projections` (`feed-fold.ts`):** scrubs
  `launches[].account`, `line.sessions` account and workspace fields,
  `line.needs[].workspace`/`workspaces`/`notified.workspace`, and host-local
  operational `NeedCause` rows whenever the viewer lacks `fleet` or `machine`
  visibility on that host.
- **`thread.get` (`feed-fold.ts`):** clears `author` on `launch` and `outcome`
  entries (which carry `obj.account`) whenever the viewer lacks `fleet`
  visibility on the reporting host.
- **`health.feeds` and `FeedHostInfo` (`feed-wire.ts`, `feed-routes.ts`):**
  withholds `host:<peer>` entries from `filterHealthForGrant` and omits
  `lastReportAt` / per-host staleness on `FeedHostInfo` for hosts where the
  viewer lacks `fleet` visibility; `FeedHostInfo` exposes coarse
  `ownership: "mine" | "fleet" | "peer"` and never reveals another
  contributor's `owner_viewer` ID.
- **`receipt.get`:** requires `fleet` visibility on the target host and returns
  `404 no-receipt` when the viewer lacks `fleet` visibility on that host to
  avoid confirming existence (owned hosts under `fleetScope: "owned"`; hosts
  whose full enrolled scope is covered by the grant under `fleetScope: "all"`).
- **Direct fit with Relay's Work and Health views
  ([Relay prototype](prototypes/relay-dashboard/README.md)).**
  - **Work view** merges shared `public` items across granted repositories with
    the contributor's own workstation status; the host filter lets a
    contributor isolate their own workstation (`mine`) or shared owner hosts
    (`fleet`).
  - **Health view** renders hub health for granted repositories alongside
    capacity, occupancy, account walls and stale-host coverage strictly for
    hosts where the viewer holds `fleet` visibility — honoring Relay's handoff
    contract (*"Respect owner visibility for machine and fleet resources"*).
- **Stateful cursor grant revisions and scope invalidation.** Extend
  `FeedCursorData` (`plugin/hub/core/feed-wire.ts`) with `grantRevision` and
  the viewer's authenticated prior scope: the `grantedRepositories` and
  `ownedHosts` the cursor was issued for, signed with an HMAC under an HKDF
  cursor subkey derived from `auth.secret_file` (or a persisted directory
  secret generated when human auth is disabled). Every `/feed` response
  returns the active `grantRevision` and `grantExpiresAtMs`. When a stateless
  `changes` call presents a cursor from an older `grantRevision` (due to
  permission narrowing, admin revocation, or host ownership change), the hub
  verifies the cursor's HMAC, compares the authenticated prior scope with the
  viewer's current grant, and responds with `reset: true` and an explicit
  `scopeInvalidation` list naming the repositories and hosts removed since
  that cursor was issued, so open dashboards drop unauthorized rows
  immediately without marking underlying work occurrences settled
  ([scope invalidation](../GLOSSARY.md#scope-invalidation)); a tampered,
  unauthenticated, or pre-upgrade cursor receives `reset: true` and a full
  snapshot refetch instead.

### Security and operational boundaries

#### Authorization lifecycle transitions

**Invariant.** Every authorization decision is driven by durable, restore-safe
hub state on a bounded freshness deadline — authorizations ordered through one
contiguous append-only ledger anchored in a private traversable `0700`
directory outside every restore and machine-loss boundary, with any lost
acknowledgement or failed commit fencing writes and serving until earlier
generations are reconciled, and an explicit audited `auth_initialized`
initialization for an existing `front` deployment; verified identity inputs
(repository permissions, configured queue grants, and organization
eligibility) stored outside sessions with one verification timestamp per
independently verified fact, each advanced only by the check that verified
it and rechecked at every decision point; and persistent host signing keys
generated and held host-locally — never by the presence, recency, or
activity of a browser session or a point-in-time backup, and fails closed
when that state is stale, restored behind, or unavailable.

- **Flow creation before validation.** `GET /auth/login` creates the
  `hub_auth_flows` row and sets `__Host-jig_flow` with fresh random state, a
  PKCE verifier and challenge, and (for OIDC) a nonce before redirecting to
  the provider; `GET /auth/callback` requires that cookie and validates state,
  verifier, and nonce hash against the stored row. A first-time browser has no
  flow cookie, and that is the ordinary case.
- **Reconciliation independent of sessions.** The hub runs
  `reconcileOwnedHosts` on its own schedule at least every
  `auth.reverify_interval` (and before any owned host's `hello`), not only
  when a browser session re-verifies, so an expired or logged-out session
  never leaves an owned host on a stale grant. It reads
  `hub_verified_identities` and `hub_viewer_grants`, never
  `hub_human_sessions`; an OIDC assertion older than
  `auth.oidc.max_assertion_age` (`oidc_verified_at`) suspends the owned
  host and watch credentials until a fresh sign-in or IdP-side check
  confirms it, and that fresh sign-in resumes the retained credentials
  without re-enrollment; a stale `orgs_sealed` verification
  (`orgs_verified_at`) older than `auth.github.max_org_age` suspends them
  the same way until the contributor signs in again.
- **Narrowing on verified write permissions and queue grants.** Owned-host
  narrowing is keyed to the repository set where `ownerViewer` still holds
  verified `write` permission **and** to the queues still permitted by
  configured queue grants (`auth.scope.queues`), separately from the viewer's
  `/feed` read grant: a `write`-to-`read` downgrade narrows the host to the
  remaining verified-`write` repositories, removing a queue grant narrows its
  `queues` even while every repository write permission remains, and
  revoking the last verified-`write` repository revokes its host and watch
  credentials.
- **Viewer revocation fence.** `jig hub revoke-viewer <viewer>` persists a
  fence in `hub_viewer_revocations` (`viewer`, `revoked_at`,
  `grant_revision`) and appends it to the externally anchored ledger that
  `/auth/login`, `/auth/callback`, `approveJoin`, and `redeemJoin` check
  atomically, invalidating every approved, unconsumed join and in-flight
  flow for that viewer; `jig hub allow-viewer <viewer>` clears the fence and
  records `viewer-reenabled` in `hub_enrollment_audit`.
- **Restore-safe authorization state.** Every revocation, narrower grant,
  and verified identity change appends to the write-ahead `hub_auth_ledger`
  in `auth.ledger_anchor`, outside every restore and machine-loss boundary,
  before advancing `auth_generation`; the writer allocates and commits only
  contiguous generations and fences further writes, authorization, and
  `/auth/*`, `/feed`, and `/v1/*` serving (`503 hub-auth-restore-pending`)
  after a lost acknowledgement or failed commit until every generation from
  `auth_generation + 1` through the anchor's highest is reconciled in
  order. After any restore or machine loss, startup reads the anchor's
  highest generation and replays every generation from
  `auth_generation + 1` through the highest into the directory partition
  before serving those requests; a missing anchor on an uninitialized
  directory with no ledger, revocation, or session rows initializes at
  generation `0` as above, and a missing anchor on an initialized hub, an
  unreadable or unreachable anchor, an anchor behind the restored
  database, or a non-contiguous sequence fails closed
  (`503 hub-auth-restore-pending`) until an operator reconciles it with
  `jig hub reconcile-auth`. A backup taken before a revocation therefore
  replays the fence and cannot reinstate the revoked viewer, host, or host
  credentials.
- **Idempotent leave acknowledgement.** `POST /v1/leave` keeps a durable
  revocation tombstone (`host_revocations`: host ID, host signing public key,
  revoked_at) and verifies the request's Ed25519 signature against the
  recorded host signing public key persisted at enrollment (not the ephemeral
  X25519 credential-sealing key), so a retry after a committed-but-lost
  revocation reaches the leave handler and receives `200 already-revoked`
  rather than `401` before invocation. Bearer-only `/v1/*` and bearer-only
  `/v1/leave` are retired at the hosted-hub cutover.

#### Explicit listener isolation

The hub keeps its listeners strictly separated so a bug or exposure in one
surface never reaches another:

| Listener | Paths | Binding and edge front | Authentication | Never serves |
| --- | --- | --- | --- | --- |
| **Webhook listener** (`webhooks.listen`) | `/webhooks/<source>` (404 everywhere else) | Loopback or private address behind the public outbound webhook tunnel (Cloudflare Tunnel / Tailscale Funnel) | Source HMAC signature verification before body parse; 25 MiB cap; per-source rate limit | `/auth/`, `/feed`, dashboard pages, `/v1/` |
| **Host protocol listener** (`host.listen`) | `/v1/*` | Loopback, private network, or a dedicated TLS reverse proxy (separate hostname/ingress from the webhook tunnel) | Enrolled `RFC 9421` Ed25519 request signature + credential + active `recoveryEpoch` (plus unauthenticated hub-signed `POST /v1/epoch` and rate-limited `/v1/join*`); bearer-only `/v1/*` retired at cutover; responses signed with hub Ed25519 key | Human session cookies, `/auth/`, `/feed`, `/webhooks/` |
| **Front feed listener** (`feed`, active in `front` and `both`) | `/feed`, `/health` | Unix socket (`0660`/`0710`) or loopback + `x-jig-front-secret` | Trusted front header (`Tailscale-User-Login`, `X-Jig-Viewer`, or validated Cloudflare Access JWT) | `/webhooks/`, `/v1/`, `/auth/` |
| **Human-auth listener** (`auth`, active in `hub` and `both`) | `/auth/*`, `/feed`, `/health` (and dashboard upstream) | Loopback behind a TLS 1.2+ reverse proxy (or Cloudflare Workers TLS) with `Strict-Transport-Security` | `__Host-jig_session` cookie on session-protected routes; `GET /auth/login` (creates the `__Host-jig_flow` cookie, state, PKCE, and optional OIDC nonce) and `GET /auth/callback` (validates them) are unauthenticated flow routes; front identity headers ignored | `/webhooks/`, `/v1/` |

- **TLS and reverse-proxy expectations.** Cookie-based human sign-in requires
  TLS end-to-end from the browser to the reverse proxy or platform edge
  (`https://` public origin in `auth.public_url`). The process adapter keeps
  its `"auth"` listener on plain HTTP loopback so TLS certificates stay with
  the team's reverse proxy (Caddy, nginx, Envoy, corporate load balancer, or
  Cloudflare edge). `jig hub serve` refuses to start with `auth.mode: hub` or
  `both` if `auth.public_url` is not `https://` (except an explicit
  loopback-only test flag in test fixtures).
- **Reverse-proxy client address extraction for `/v1/join`.** When `/v1/` sits
  behind a dedicated TLS reverse proxy, every joining laptop's direct network
  peer would otherwise appear as `127.0.0.1` and collide on `admitJoin`'s
  10-joins/hour per-address cap. Add an explicit opt-in
  `host.trusted_proxy_header` setting (honored only when the direct network
  peer is loopback, reading the rightmost untrusted client address from
  `X-Forwarded-For` or a proxy-asserted header such as `CF-Connecting-IP`),
  paired with a hub-wide join admission cap so onboarding scales smoothly to 50
  engineers without opening a denial-of-service vector.
- **Automated isolation checks in `jig doctor hub`.** `jig doctor hub` verifies:
  1. `webhooks.listen`, `host.listen`, `feed`, and `auth` bind distinct
     ports/sockets;
  2. `auth.public_url` uses `https://` and does not share the webhook tunnel's
     path prefix;
  3. `auth.secret_file` and OAuth/OIDC client secret files have mode `0600`
     owned by the hub user, and the process adapter's `auth.ledger_anchor`
     directory has mode `0700` with `0600` generation entry files;
  4. sending a forged `X-Jig-Viewer` or `Tailscale-User-Login` header to the
     `"auth"` listener is refused with `401`.

#### Compromised-laptop blast radius

An engineer's laptop runs local sessions and holds that engineer's own personal
forge/tracker credentials; if compromised, the hub limits what an attacker can
reach or disrupt across the rest of the organization:

- **Zero hub-minted forge or tracker tokens.** Compromising a laptop never
  yields the hub's GitHub App private key, Linear application token, webhook
  secrets, Ed25519 identity key, hub auth secret, or any other contributor's
  credentials.
- **Strict `HostScope` confinement.** The laptop's host and watch credentials
  can `read`, subscribe to `changes`, `report`, and `claim` only inside the
  repositories verified at enrollment. Any target outside `HostScope` returns
  `403 outside-scope`.
- **No repository owner-lease takeover.** Because self-enrolled laptops carry
  `owner_eligible = 0`, a compromised laptop cannot acquire or renew
  `owner_leases`, cannot receive an `owner_release_proof`, cannot deadlock
  `release-owner --undo`, cannot forge shared notices, cannot project dispatch
  labels, cannot trigger steward or `epic-accept` passes, and cannot pollute
  Reactive Remediation's canonical-issue reconciler.
- **Collision-proof host isolation.** Because self-enrolled host IDs include
  `owner_viewer` and `redeemJoin` refuses conflicting owners or manual hosts, a
  compromised contributor account cannot overwrite a headless owner host's or
  teammate's enrollment.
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
- **Instant containment.** Running `jig hub revoke <host>` or
  `jig hub revoke-viewer <viewer>` (which revokes the viewer's owned hosts by
  default) immediately rejects all future `/v1/` calls from the laptop,
  revokes the contributor's browser sessions and owned host and watch
  credentials, lets its active hub claims lapse after the 60-second drain
  margin, triggers `scopeInvalidation` on dashboards, and preserves the full
  timeline in `hub_enrollment_audit`. Rotating the contributor's own personal
  forge/tracker tokens stays an organizational incident step outside the hub.

#### Simultaneous reconnect throttling (20–50 laptops losing hub connectivity)

> **Managed-mode cutover alignment ([ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md) v1.11).**
> At the hosted-hub cutover, independent offline fallback dispatch is retired
> for managed repositories: losing hub contact pauses new managed admissions
> rather than falling back to direct forge/tracker polling or claims. The
> full-jitter exponential reconnect backoff and signed `503 hub-busy` `retryMs`
> controls below remain active at cutover to prevent reconnect stampedes; the
> tiered fallback budget and contributor outage austerity controls apply only
> to pre-cutover installations that still permit offline fallback.

When a hub restarts, undergoes maintenance, or becomes unreachable during a
network outage, 20 to 50 enrolled laptops can detect failure within their
2-second ordinary call deadline at nearly the same moment. Without fleet-aware
throttling, simultaneous fallback would starve always-on owner hosts on shared
quotas (especially Linear's hourly complexity budget or GitHub organization
secondary rate limits) and stampede the hub on recovery.

Complementary controls prevent thundering herds in both directions:

1. **Full-jitter exponential reconnect backoff and signed load shedding
   (protects the hub on recovery).**
   - Replace the fixed 0–60s reconnect jitter with full-jitter exponential
     backoff across consecutive unreachable checks: base delay `15s`, factor
     `2`, cap `300s` — on consecutive failure `k`, wait uniformly at random in
     `[0, min(300s, 15s * 2^(k-1))]`.
   - When a restarting hub's admission queue is saturated, `/v1/hello` may
     answer with a signed `503 hello-busy` JSON body carrying `error.retryMs`
     (covered by the hub's Ed25519 signature over `[nonce, status, body]`,
     matching `plugin/hub/core/routes.ts` — hosts never honor unauthenticated
     HTTP `Retry-After` headers on `/v1/`).
   - Spreads 50 returning laptops smoothly across several minutes rather than
     slamming `/v1/hello` and `/v1/report` backfill simultaneously.
2. **Tiered fallback budgets and contributor outage austerity (protects owner
   hosts and upstream APIs during outage).**
   - **Separated budget counts (`budget-counts-v2`).** Extend
     `plugin/hub/core/budget-counts.ts` and
     `plugin/shared/outbound/fallback-share.ts` with additive
     `ownerEligibleHosts` and `contributorHosts` counts alongside legacy
     `hosts` in `hello.budgets`:
     - On shared-credential or organization-wide tracker budgets (Linear
       team/workspace quotas), reserve half (50%) of the fallback allowance
       for `ownerEligibleHosts` (divided among them) and divide the remaining
       half across `contributorHosts`, preventing 48 contributor laptops from
       starving 2 headless owner hosts down to 2% of quota (when no owner
       host is enrolled, the whole allowance divides across
       `contributorHosts`).
     - **Legacy hosts keep the reservation.** Legacy hosts read only
       `hello.budgets.<service>.hosts` as their divisor
       (`plugin/dispatch/lib/hub-budget-counts.ts`,
       `fallback-share.ts`), so the hub reports that legacy v1 field as the
       effective divisor for the asking host: `2 * ownerEligibleHosts` to an
       owner-eligible host, and `2 * contributorHosts` to a contributor
       host when an owner-eligible host is enrolled (`contributorHosts` when
       none is) — the v2 counts are sent beside it — so a legacy owner host
       still receives its reserved share instead of 1/50. The hub advertises
       `budget-counts-v2` once every active host has advertised support;
       mixed-version fleets fall back to these per-host v1 divisors, and a
       mixed-version test covers legacy and v2 owner and contributor hosts.
     - On per-user forge credentials (where each contributor laptop uses its
       own personal GitHub user token with its own primary hourly limit),
       contributors apply jittered stagger and active-work-only austerity
       (below) to stay under GitHub organization secondary abuse limits without
       artificially dividing their personal primary limit by 50.
   - **Contributor-only outage austerity.** While the hub is unreachable, a
     host running in contributor mode (`owner: false`) enforces extra
     bounds:
     - **Fallback probe floor with full jitter:** background change probes back
       off to at least a 5-minute floor (`fallback.contributor_probe_floor`,
       default `5m`) with full random jitter.
     - **Active-work-only fallback reads:** ticks during hub outage query only
       repositories where the laptop currently holds an active drive, pickup,
       or `serve[]`-assigned open work rather than sweeping every enrolled
       repository's full open-PR and merge inventory.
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
  permission re-verifications (and revocations/narrowings),
  `reconcileOwnedHosts` runs, viewer fences and re-enables,
  authorization-ledger replays and `hub-auth-restore-pending` refusals, CSRF
  refusals, and JWKS refresh latency.
- **Self-enrollment telemetry:** self-enroll confirmations, refusals by reason
  (`no-write-permission`, `host-cap-reached`, `code-mismatch`, `host-conflict`,
  `disabled`, `viewer-revoked`), `/v1/leave` calls (including
  `already-revoked` acknowledgements), and host revocations by owner.
- **Feed visibility and contributor telemetry:** `/feed` requests by `fleetScope`
  (`none`, `owned`, `all`), `scopeInvalidation` emissions, `owner-ineligible`
  refusals in `hello` and `/v1/renew`, `hello-busy` load-shedding counts, and
  host-reported fallback-throttled probe counts.
- **Telemetry safety:** planted-secret tests prove OAuth codes, OAuth access
  tokens, OIDC ID tokens, session cookies, CSRF tokens, HKDF subkeys, and PKCE
  verifiers never reach logs, metrics, spans, error reasons, or enrollment
  backups.

## Build order

Each wave is one cohesive, shippable pull request with its own tests and
acceptance bar. On the hosted Hub, steps O2 to O7 of
[the first delivery](#the-first-delivery-one-company-one-oidc-provider-okta-first)
come before these waves and take Wave 5's OIDC provider ahead of Wave 2's
GitHub OAuth provider.

1. **Wave 1 — Host-owner-scoped `/feed` visibility and grant revisions.**
   Add `owner_viewer`, `owner_eligible`, and `enrollment_mode` to
   `hub_enrollments`, add `fleet_scope` (`none | owned | all`),
   `grant_revision`, and `source` to `hub_viewer_grants` in
   `plugin/hub/storage/schema.ts` (registered in
   `plugin/shared/records/registry-hub.ts`), scope `syncViewerGrants` to
   `source = 'settings'`, extend `parseFeedGrants` for static `fleet` with the
   compatible migration (absent `fleet` parses as `"all"` and existing
   `source = 'settings'` rows migrate to `"all"`, explicit `fleet: false`
   parses as `"none"`), switch `feedRoute` to storage-backed grant
   resolution, implement field-level `public`/`fleet`/`machine` scrubbing
   across every `/feed` operation (`hello`, `snapshot`, `changes`,
   `log.rows`, `receipt.get`, `thread.get`, `projections`, and
   `health.feeds`), encode `grantRevision` and the HMAC-authenticated prior
   scope (`grantedRepositories`, `ownedHosts`) in `FeedCursorData` to emit
   explicit `scopeInvalidation` on grant narrowing or host revocation, and
   add `jig hub set-owner`. No cookie-authenticated viewer exists until
   Wave 2, so every front listener continues on the existing path, now
   filtered.
   - *Acceptance:* contract tests across every `/feed` operation prove a
     contributor (`fleetScope: "owned"`) sees shared `public` work plus their
     own enrolled host's `fleet`/`machine` facts and zero `fleet`/`machine`
     facts from any peer's host (including `changes` receipts, `projections`
     accounts/workspaces, `thread.get` accounts, and `health.feeds`
     staleness); `receipt.get` returns `404` for hosts where the viewer lacks
     `fleet` visibility; grant narrowing bumps `grantRevision` and emits
     `scopeInvalidation` naming the removed repositories and hosts without
     marking work settled; a tampered or pre-upgrade cursor gets `reset: true`
     and a full snapshot refetch; Relay Work and Health snapshot folds render
     scoped views cleanly; an upgrade test shows existing static settings
     grants keep the host details and receipts they receive today and
     `auth.mode: front` passes unchanged.
2. **Wave 2 — Portable `HumanAuthPort`, `"auth"` listener, session storage, and
   GitHub OAuth provider.**
   Prerequisite: Wave 1's field-level visibility filtering and grant
   revisions, so the first cookie-authenticated `/feed` is authorized and
   scrubbed. Add `HumanAuthPort` in `plugin/hub/core/human-auth.ts`, extend
   `ServingPort` (`"auth"` listener, `HubRequest` cookies/origin/CSRF fields,
   `HubResponse` `setCookies`) and `OutboundPort` (`idpRequest`), add
   `hub_auth_flows` and `hub_human_sessions` in
   `plugin/hub/storage/schema.ts` (registered in
   `plugin/shared/records/registry-hub.ts`, keeping sessions out of
   `backup.ts`), add `hub_verified_identities`, `hub_auth_generations`,
   `hub_auth_ledger` (with its ordered `auth.ledger_anchor` write-ahead
   mirror, a `0700` directory with `0600` entry files on the process
   adapter, and the `auth_initialized` first-start marker), add per-fact
   `repos_verified_at`, `orgs_verified_at`, and `oidc_verified_at`, and
   `hub_viewer_revocations`, implement
   `/auth/{login,callback,logout,logout-all,me}` with HKDF-derived keys,
   `__Host-` cookies, `/auth/login` creating the flow cookie/state/PKCE
   verifier (and OIDC nonce) and `/auth/callback` atomically consuming and
   validating them, session rotation, and CSRF/PKCE checks, keeping only
   `/auth/login` and `/auth/callback` unauthenticated, implement
   `reverifyGrants` over `principal.groups`, `groups_sealed`, and
   `orgs_sealed` plus scheduled `reconcileOwnedHosts` reading
   `hub_verified_identities` (suspending stale assertions and resuming on
   fresh sign-in, each check advancing only its own timestamp), add the
   contiguous write-ahead ledger protocol with its reconciliation fence,
   anchored restore replay, first-start initialization for `front`
   deployments, and fail-closed fence, add `front:` namespace
   normalization and the existing grant migration, narrow owned host scopes
   to the remaining verified-`write` repositories and configured queue
   grants or revoke their credentials when live authorization is withdrawn
   (including on a `write`-to-`read` or queue-only downgrade), ship the
   GitHub OAuth provider verifying immutable `github:<id>` and live
   repository permissions via the hub's GitHub App (`Metadata: read`), add
   `jig hub revoke-viewer` (persisting the viewer fence, its ledger row,
   and revoking the viewer's owned hosts by default) and `jig hub
   allow-viewer`, turn on cookie-authenticated `/feed` on the `"auth"`
   listener, and add `auth.mode: front | hub | both` listener isolation
   checks in `jig doctor hub`.
   - *Acceptance:* `scripts/check-portability.ts` and
     `scripts/check-records-registry.ts` pass; negative tests reject invalid
     state, PKCE mismatch, wrong or `null` `Origin`, missing CSRF token, open
     `return_to` redirects, session fixation, concurrent callback replay,
     and spoofed front headers on `"auth"`; a first-time browser with no
     cookies completes `/auth/login` → provider → `/auth/callback`,
     `/auth/login` creating the flow cookie, state, and PKCE verifier (and
     OIDC nonce), and `/auth/callback` fails closed when they are absent or
     mismatched; `front:`, `github:`, and `oidc:` viewer keys cannot
     collide; restoring an enrollment backup taken before
     `jig hub revoke-viewer` replays the ledger and cannot reinstate the
     revoked viewer or their host credentials, even when the database and
     hub machine are both restored, an initialized hub with a missing,
     unreadable, unreachable, or older anchor or a non-contiguous
     generation sequence fails closed until `jig hub reconcile-auth`, and on
     the process adapter the anchor directory is `0700` with `0600` entry
     files; an upgraded `auth.mode: front` deployment with no anchor, no
     `auth_initialized` marker, and no ledger, revocation, or session rows
     initializes the anchor at generation `0` and serves `/feed` and `/v1/*`
     unchanged without an operator, while an initialized hub whose anchor is
     deleted fails closed; a crash between the ledger acknowledgement and
     the directory transaction replays the missing entry at startup, a lost
     acknowledgement followed by another operation fences writes and
     authorization until the earlier generation is reconciled and never lets
     the later operation skip it, and an unacknowledged append changes no
     directory state; without a browser session, reconciliation reads
     `hub_verified_identities`, suspends owned host and watch credentials
     when `oidc_verified_at` is older than `auth.oidc.max_assertion_age` or
     `orgs_verified_at` is older than `auth.github.max_org_age`, advances
     only the timestamp of the fact each check verified (repeated repository
     permission checks after IdP or organization removal never extend
     `orgs_verified_at` or `oidc_verified_at`), and a fresh sign-in
     resumes the retained credentials without re-enrollment, including when
     a scheduled run is slightly late; a removed contributor's owned hosts
     narrow or revoke their credentials and cannot rotate, including when
     their browser session expired or logged out, on a `write`-to-`read`
     downgrade (repository narrowing), on a queue-only grant removal (queue
     narrowing), and when the last verified `write` repository is removed
     (revocation); `jig hub revoke-viewer` fences the viewer so sign-in and
     pending-join redemption fail closed until `jig hub allow-viewer` clears
     it; planted-secret fixtures prove zero tokens or secrets appear in
     storage, backups, or telemetry; a hub running `auth.mode: hub` serves
     filtered `/feed` across restarts and `auth.mode: front` passes unchanged.
3. **Wave 3 — IdP-verified host self-enrollment and `POST /v1/leave`.**
   Prerequisite: Wave 2's `HumanAuthPort` and `"auth"` listener. Before
   enabling `enrollment.self_enroll.enabled`, enforce `owner_eligible = 1`
   across `hello` (`owner-routes.ts`) and `/v1/renew` (`claim-routes.ts`),
   `readOwnerRecipient` (`release-owner --to`), `sealOwnerUndo`, and
   `jig hub set-owner-eligible`, so a self-enrolled host cannot claim,
   renew, or acknowledge owner duties. Extend `hub_joins` and signed
   `JoinGrant` with `ownerViewer`, `enrollmentMode`, and `ownerEligible`,
   derive self-enrolled host IDs from `[ownerViewer, machineId, user]` with
   atomic `409 host-conflict` protection in `redeemJoin`, implement
   `/auth/enroll` with typed-code and host `publicKey`-fingerprint
   confirmation, fresh live write-permission and queue-grant checks at
   approval and redemption, atomic per-viewer/hub host-cap enforcement in
   both `approveJoin` and `redeemJoin`, pinned hub fingerprint
   verification against an independently obtained `--fingerprint`, add
   `host.trusted_proxy_header` for proxied `/v1/join` rate limiting,
   generate and persist a host Ed25519 signing key on the host before
   `POST /v1/join` (accepted by `startJoin` and recorded on
   `hub_enrollments.host_signing_public_key` and
   `host_revocations.host_signing_public_key`), add `POST /v1/leave` with
   a retryable local revocation intent, a signature verified against the
   recorded host signing public key, and a durable `host_revocations`
   tombstone for idempotent `already-revoked` acknowledgement for
   `jig hub leave`, `/auth/hosts` self-revocation, and
   `jig hub revoke --owner <viewer>`, authenticating every `POST /v1/leave`
   request with the host's Ed25519 `RFC 9421` signature under the current
   `recoveryEpoch` (with no bearer-only fallback).
   - *Acceptance:* a contributor enrolls a workstation end-to-end without
     `jig hub approve`; pinned Ed25519 fingerprint verification against the
     independently obtained fingerprint holds, and a reply signed by another
     key is refused; device-code phishing links without typed code/key
     confirmation fail; host-ID collision against a manual or peer host fails
     with `409 host-conflict`; access removed between approval and
     redemption (including a `write`-to-`read` downgrade) fails with
     `403 no-write-permission`, a queue grant removed between approval and
     redemption fails with `403 outside-scope`, and a downgraded owned host
     narrows to the remaining verified-`write` repositories; a viewer revoked by
     `jig hub revoke-viewer` cannot sign in again and its pending approved
     join fails closed at redemption until `jig hub allow-viewer` clears the
     fence; concurrent joins cannot bypass `max_hosts_per_viewer`; a
     self-enrolled host's owner lease claim/renewal, `release-owner --to`,
     and undo acknowledgement are refused; an unreachable-hub `jig hub leave`
     retains its pending intent and keeps retrying until revoked; every leave
     is verified with the persistent host Ed25519 signing key under the current
     `recoveryEpoch` (unsigned or bearer-only leave requests fail closed), and
     a signed leave retried after a committed-but-lost response reaches
     `POST /v1/leave` and receives `200 already-revoked`;
     `jig hub revoke --owner` frees slots and audits cleanly.
4. **Wave 4 — Contributor-only dispatcher mode and simultaneous fallback
   throttling.**
   Prerequisites: Hub Wave 2's `owner-leases-v1` and `silent-host` scheduled
   job ([control-plane.md § Second wave](control-plane.md#second-wave-claims-owner-leases-and-silent-host-notice)),
   and Wave 3's hub-side `owner_eligible` fence. Add `mode: contributor`
   validation in `~/.jig/dispatch.yaml` (defaulting `owner: false`, refusing
   `owner: true`, `owner_release_proof`, and owner-only stages, requiring
   non-empty `serve[]` and filtering pickup, rearm, and follow-up candidates
   to matching `serve[]` identities in `tracker.ts` and `tick-observe.ts`),
   distinguish contributor laptops in `silent-host`, add signed
   `503 hello-busy` + `error.retryMs` load shedding, implement full-jitter
   exponential reconnect backoff, and ship `budget-counts-v2` tiered fallback
   budgets (with the legacy-safe per-host v1 divisors) plus contributor
   outage austerity.
   - *Acceptance:* a 50-host simulation (2 headless owner hosts + 48
     contributor laptops joining, sleeping, waking, and losing hub connectivity
     simultaneously) verifies zero owner-lease thrashing, non-deadlocking
     `release-owner --undo` while 48 laptops sleep, refusal of `release-owner
     --to` on contributor hosts, zero duplicate notices or Reactive Remediation
     reconciler runs, no contributor laptop picks up team-wide or factory
     work outside its `serve[]` on pickup, rearm, or follow-up, protected
     owner-host fallback share on shared quotas in mixed-version (legacy v1
     and v2) fleets, and spread-out hub reconnect recovery.
5. **Wave 5 — OIDC provider for enterprise identity providers.**
   Add portable OIDC discovery, JWKS caching, and Web Crypto JWT signature
   verification in `plugin/hub/core/human-auth-oidc.ts` via
   `OutboundPort.idpRequest` (HTTPS only, non-private addresses, no redirects),
   fail-closed `auth.oidc.group_grants` mapping against the stored sealed
   verified `groups` claim, mandatory `auth.oidc.forge_login_claim` verified
   against the hub's GitHub App for self-enrollment (config rejected at
   startup when self-enrollment is enabled without it), and
   `jig doctor hub` OIDC verification.
   - *Acceptance:* tested against mock Okta, Microsoft Entra ID, and Google
     Workspace discovery and JWKS key-rotation fixtures; wrong issuer, wrong
     audience, expired token, nonce mismatch, `alg: none`, unverified email,
     missing forge login claim, private-address endpoints, HTTP redirects,
     and unmapped groups all fail closed; a changed `group_grants` policy
     re-evaluates the stored sealed `groups` through `reverifyGrants`;
     `scripts/check-portability.ts` passes on both the process adapter and
     the portable core suite.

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
- **Interactive OIDC-to-GitHub account linking.** Wave 5 pairs OIDC viewers
  with GitHub write checks through `auth.oidc.forge_login_claim`; a separate
  account-linking table and OAuth handshake waits until a team's IdP cannot
  emit a verified forge-login claim.
- **[SAML](../GLOSSARY.md#saml) 2.0 and [SCIM](../GLOSSARY.md#scim) directory
  provisioning.** OIDC covers modern enterprise IdPs with portable Web Crypto
  verification; SAML and SCIM wait for an explicit team need and reopen
  ADR-0016 if requested.
- **Serving `/auth/` or `/v1/` on the public webhook tunnel.** The webhook
  listener and its tunnel remain dedicated exclusively to `/webhooks/<source>`.
- **Multi-tenant hubs across unrelated organizations.** One hub continues to
  serve one person or one organization, per
  [control-plane.md](control-plane.md#what-the-hub-is). One person's several
  organizations and GitHub accounts are one hub's scope, not tenants: the hub
  holds one credential per GitHub owner (an installation of its GitHub App,
  or a token of that owner), reads and publishes for each repository with its
  owner's credential only, and refuses a repository whose owner has none
  ([ADR-0016 v1.14](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-21--one-persons-several-github-owners-are-one-hubs-scope-v114)).

## Review

On 2026-12-15 an independent fresh-context reviewer subagent examined the
design, ADR-0016 v1.10 amendment, and build order at commit
`a0e718e5289ba4193403a16af799cda03b4146a4`.
