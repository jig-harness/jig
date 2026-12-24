# Jira Cloud as a source of the hosted Hub: design

**What problem this solves.** The hosted Hub reads issues from GitHub,
Linear and Jira Cloud, and starts work on those of GitHub and Linear only. A team that tracks its work in Jira Cloud cannot have the Hub
pick up its issues, claim them and report back on them. The skills and the
local dispatcher already have a Jira Cloud adapter, but the Hub and its
dispatcher cannot use it. With this built, a team keeps its code on GitHub
and its issues in Jira Cloud, and the Hub serves those issues as it serves
Linear's.

This is the design of [plan.md](plan.md) item 65. Steps 1 to 4 of its
[build order](#build-order) are built.

## What it starts from

**The Hub's core is neutral; its edges are not.** Issue identity, offers,
leases, blockers and the checks of who may start work do not depend on the
tracker. The code around them chooses by the kind of source, which is read
from the source instance's ID in one place
([`source-kind.ts`](../packages/protocol/src/source-kind.ts)): a Jira site's
is `jira.<cloudId>`. The dispatcher refuses an issue of a kind it has no
tracker for. In the Hub, the settings file keeps one entry per kind
(`sources.github`, `sources.linear`, `sources.jira`). The subjects the Hub serves and the
pickup labels come from one list of typed sources
([`sources-config.ts`](../packages/hub/src/program/sources-config.ts)), and
the breaker keys, the tracker's lister and the webhook's route and signature
check are each chosen by kind. What only one kind has is still built from
that kind's own entry: its reader, its share of the budget, its credential
files, its webhook handler and how its issues map to a repository. A new
kind brings its own. A source with a REST API reads through
[`rest-transport.ts`](../packages/hub/src/adapters/sources/rest-transport.ts),
which shares the breaker, the budget and the quota wait with the GraphQL
sources.

**The Hub has a small Jira reader of its own**
([`jira-reader.ts`](../packages/hub/src/intake/jira-reader.ts)). The harness
package depends on the Hub's, so the Hub cannot import the Jira core from it.
A project is known by its numeric ID, and an issue by its own, because both
stay when somebody renames the project's key. People see the key.

**The pure Jira core is separate from the harness's runtime.** It sits under
[`packages/harness/src/shared/tracker/jira/core/`](../packages/harness/src/shared/tracker/jira/core/)
with no file, home-directory, process or environment access: the credential,
the quota store and the lock are passed in. The harness's adapter in
[`packages/harness/src/shared/tracker/jira/`](../packages/harness/src/shared/tracker/jira/)
is a thin wrapper that supplies them. The core holds the JQL it builds, the
issue model, the conversion to and from Atlassian's document format, pages,
relations, state and field mappings, facets, and how the transport classifies
errors and rate limits, so it can be imported without the harness's runtime.
The Hub and dispatcher packages still bundle only `plugin/shared`
([tools/packages/README.md](../tools/packages/README.md)).

## What is decided

- **Jira Cloud only.** The adapter speaks Jira Cloud's REST API version 3
  only. Atlassian ended sales of new Data Center subscriptions to new
  customers on 2026-03-30, and Data Center reaches its end of life on
  2029-03-28.
- **One [service account](../GLOSSARY.md#service-account) per Jira site.**
  The site's administrator creates it, gives it a role on the served
  projects only, and hands over two credentials: one that reads, which the
  Hub holds, and one that reads and writes, which only the dispatcher holds.
  The Hub writes nothing on Jira; the claim and every later write are the
  dispatcher's, as on the forge and on Linear
  ([ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#amendments)).
- **A served project has one server.** A Jira project the Hub serves is
  served by that Hub alone: by no other Hub (its
  [source binding](../GLOSSARY.md#source-binding),
  [ADR-0035](../docs/adr/ADR-0035-a-hub-keeps-its-bindings-until-an-owner-adds-a-registry.md)),
  no dispatcher outside the Hub and no skill host. The Hub cannot enforce
  this: its binding is its own record, and nothing outside it excludes
  another server. So setup asks the operator to confirm it for each
  project, and a claim the issue's history shows came from another server
  (see [Claiming](#claiming)) stops the project until the operator confirms
  again. Between such a claim and its discovery two servers can start the
  same issue, and a server that works with a person's credential and writes
  no marker is not discovered.
- **An assignment must be traceable to a person.** Work starts from an
  assignment only when the issue's history shows who made it. An assignee
  set when the issue was created, or by an automation rule, starts nothing.
  The team starts such an issue with the pickup label or a fresh assignment.
- **The code stays on GitHub.** Every pull request the Hub publishes goes to
  a GitHub repository, so each served Jira project maps to one.

## How it works

### Reading

The Hub polls each served project with one search for the issues updated
since its last pass (`updated >=` in JQL), started a margin before the
previous cursor so that passes overlap, then reads each changed issue by
its key. JQL reads a date to the minute, in the time zone of the
credential's Jira profile, so the Hub writes the cursor in that zone and
the margin covers a clock change. The cursor moves only once every page of
a pass is read. An update that the index shows later than the overlap is
found by a sweep that lists every open issue of the project, as the Hub's
regular sweep does for the other sources, and those changed in the last day. Jira's search index can lag a
write by "[a few seconds to
minutes](https://developer.atlassian.com/cloud/jira/platform/search-and-reconcile/)",
so a decision is never made from a search result. After its own writes the
dispatcher names the issues it changed (up to 50) so the next search
includes them. Polling keeps the five-minute floor of [outbound
calls](outbound-calls.md) until the Hub reads Jira's quota headers. Jira's
"is blocked by" links become the Hub's blockers, and its status categories
and priorities map to the Hub's normalized states and priorities.

[Jira Cloud webhooks](https://developer.atlassian.com/cloud/jira/platform/webhooks/)
can be verified today: a webhook an administrator registers with a secret
carries an HMAC signature in its `X-Hub-Signature` header, and one an
OAuth 2.0 app registers carries a token signed with the app's secret. A
delivery can come more than once (its `X-Atlassian-Webhook-Identifier`
stays the same across retries) or not at all after its retries. So
webhooks come after the first version and only shorten the wait; polling
stays as the sweep that finds what they miss.

### Starting

Work on a served project starts as it does on Linear: from the pickup label,
or from a person's assignment to the served identity that the issue's
history attributes to that person.

### Claiming

Jira has no conditional write: no compare-and-set on assignment, transition,
comment or issue property. So Jira cannot be the lock.

1. **The Hub's lease is the lock.** The Hub grants one exclusive
   tracker-assignment lease per issue; the source instance joins its key.
2. **The dispatcher reads the issue by key before it claims,** never by
   search, and refuses when the issue is in progress or assigned to
   someone else.
3. **The dispatcher writes the claim:** it records the intent in its effect
   ledger, then sets the assignee, moves the issue to its in-progress
   status and adds a marker comment naming the lease.
   For an issue a person assigned to the served identity, the assignee is
   already set, and the dispatcher writes only the status and the marker.
4. **It checks the claim in the issue's history,** looking only at changes
   made since it recorded the intent. For a label pickup: exactly one
   change of assignee, from nobody to ours, made by the service account.
   For an assignment pickup: no change of assignee since the intent, and
   the newest change before it made by a person (the start rule above).
   This is the proof the Linear claim already uses. A Jig claim marker
   naming another lease, or a change of assignee or status made by an
   account that is neither the service account nor a person, stops the
   project until the operator confirms again that nothing else serves it.
   Another server that works with a person's credential and writes no
   marker looks like that person's own edit; against it only the
   operator's confirmation guards.
5. **A failed claim takes back only what is still its own.** Each write
   (assignee, status, marker) is an entry in the effect ledger. When the
   proof fails or Jira refuses the transition, the dispatcher undoes each
   write only while the issue's history shows no later change to that
   field, and puts back a replaced assignee on the same condition. Anything
   it cannot undo safely it leaves as it is and raises as a need for a
   person. Jira has no conditional write, so an undo could otherwise
   overwrite a newer change.
6. **A lost answer is settled from history** on the next pass, so an
   uncertain write is not made twice. An issue in progress with the marker
   of the Hub's own live lease is the dispatcher's, not someone else's.

### Writing back

On publication the dispatcher moves the issue through the team's configured
statuses, adds one comment with the pull request's link (written so that a
replay does not add a second), and files follow-up issues linked to it.
A follow-up's creation and its link are separate entries in the effect
ledger. The created issue carries a marker naming that entry, and after a
lost answer the dispatcher looks for the marker, waiting longer than the
index lag, before it creates again; the link is retried until the history
shows it. The
page shows Jira's refusals in its own words.

### Signing in

The service account signs in with an
[OAuth 2.0 client credential](https://support.atlassian.com/user-management/docs/create-oauth-2-0-credential-for-service-accounts/),
whose access token lasts 60 minutes, or with a
[scoped API token](https://support.atlassian.com/user-management/docs/manage-api-tokens-for-service-accounts/),
which lasts at most 365 days. Both call the site through
`api.atlassian.com/ex/jira/<cloudId>`, which the adapter already speaks.
An organization has
[five service accounts free](https://support.atlassian.com/user-management/docs/understand-service-accounts/);
more need Atlassian Guard, and the OAuth credential needs the
organization's centralized user management. Setup checks the account's
rights read-only and refuses one that can administer the site or reach a
project the Hub does not serve. It also refuses a Hub credential whose
scopes include a write, or whose scopes it cannot read; whether each kind
of credential reports its scopes is part of the live proof below.

## Build order

Each step is one pull request. Without `sources.jira`, a running Hub
serves GitHub and Linear issues as before.

1. **Room for a third source in identity.** A source kind replaces the
   "GitHub, else Linear" tests; the tracker-assignment claim key includes
   the source instance, and leases and offers stored without it keep
   counting; the app accepts issue identifiers that are not UUIDs. An
   earlier release cannot read an offer stored with the new key, so the Hub
   stores the key without the instance until `sourceInstanceClaimKeys` is
   on. A later release turns it on, once the release to return to reads
   both keys. Two sources of one kind need it on. Proved by
   every GitHub and Linear suite passing unchanged, and by a fake third
   source carried through offer, lease and claim.
2. **Source kinds in the Hub's configuration.** The Hub reads its settings
   file, unchanged, as a list of typed sources; the scheduler picks each
   source's lister from its kind; the request type and transport admit
   REST beside GraphQL; the webhook verifier and routes are chosen by kind.
   Proved by the same suites unchanged, the install test, and a fake REST
   source that lists and reads.
3. **The pure Jira core moves under `packages/harness/src/shared`**
   (`tracker/jira/core`), with the credential, the quota store and the lock
   passed in; the harness keeps thin wrappers.
4. **The Hub reads Jira:** `sources.jira`, the reader, the `updated >=`
   lister with its cursor, the blocker, state and priority mappings, and a
   breaker on Jira's quota.
5. **Sign-in and setup:** the client-credential exchange and its renewal,
   custody of the credential files, the read-only setup check, source
   health and the install step.
6. **The dispatcher claims on Jira,** through the steps above, with race
   tests: a concurrent assignment, a lost answer, a transition Jira does
   not offer, and history that shows a write late.
7. **Write-back:** statuses on publication, the pull request comment and
   follow-ups.

Steps 1 to 3 are worth doing without Jira: they remove Linear-only
assumptions and carry no Jira risk. Steps 4 and 5 follow once Jig's own Jira
site exists; steps 6 and 7 start when a team on Jira has a start date.

**Testing without a team's Jira.** The adapter's fake transport, and a
small fake Jira server whose requests and answers are checked against
Atlassian's published OpenAPI description of the version 3 API, test every
step. Before the first team, a Jira Cloud site of Jig's own on the Free
plan, with one service account, proves what fakes cannot: the claim race,
transitions, how soon history shows a write, how far search lags,
whether a service account can be assigned issues, whether the issue's
history tells a service account from a person, and whether each kind of
credential reports its scopes. Atlassian's pages do not
say whether the Free plan offers service accounts or whether one can be an
assignee; that site settles both first.

## Left out

- **Data Center,** for the reasons above.
- **A Forge app.** It would install once per site and need no secret from
  the customer, but costs a manifest, verification of its invocation token
  and an install flow. Revisit it when Jira teams stop being rare or a
  customer refuses to hand over a credential.
- **OAuth 2.0 (3LO) apps and personal API tokens.** Both act as a person,
  and stop working when that person leaves.
- **Connect apps.** Atlassian no longer accepts new ones, and their support
  ends on 2027-01-31.
- **Webhooks in the first version,** and code hosted outside GitHub.

## Review

Reviewed on 2026-12-24 by an independent session with fresh context, which
wrote neither the design nor its first step: the design at commit
`a46ff98712`, checked against the Jira adapter there and the pull request
that builds step 1.
