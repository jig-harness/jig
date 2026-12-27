# Who can see work, change settings and spend an account

**What problem this solves.** Two people sharing a repository and a Linux
executor need different inboxes. Giving one person another repository to
watch must never give them the other person's account, work history or bill.

Proposed extension to [the hub](control-plane.md) (retired plan item 49) and [plan](plan.md) item 63 after scoped activation.
The [hosted contract](hub-protocol/README.md) and [server administration
work](https://github.com/jig-harness/jig/issues/3532) separate viewer sessions
from enrolled machines. A scoped bearer credential can narrow access when
its grant changes. That alone cannot prove who owns a tracker account or
who consents to spend. This proposal extends [enterprise sign-in](hub-enterprise-auth.md)
and [host authority](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md).
The classifications below await review in [#3849](https://github.com/jig-harness/jig/issues/3849).

## How it works

### Sign in and select work

A private network such as Tailscale limits reachability. Sign in separately
through the [hub](../GLOSSARY.md) authentication listener using GitHub or
workspace OpenID Connect. Reuse the enterprise design's login, callback,
session rotation, upstream verification, logout and logout-all flows.
Key a GitHub identity by provider instance and immutable user ID, a workspace
identity by issuer and subject. Keep legacy front identities in their own
namespace. Never merge by email, handle, display name or matching avatars.

A person may link several GitHub identities. Require fresh proof of both
accounts and membership, with a unique binding per external identity within
the organization. Bind Linear workspace/user IDs and Jira Cloud site/account
IDs through provider verification or a reviewed directory mapping verified
against the source. Store issuer, external ID, principal, proof reference,
verifier, revision, expiry and revocation. Show the person their links.
Quarantine duplicates and require re-verification on transfer. For Okta with
different usernames, retain the enterprise design's verified forge-login
claim and check it against the immutable GitHub identity. Supporting issuers
without that claim needs separate review. An administrator typing a name
cannot stand in for proof. Unlinking stops dependent routes immediately.

For each selected identity intersect current GitHub access, organization
and repository grants, viewer scope and any required team restriction.
A tracker fact also needs current tracker access. A personal working set
then filters lists and their totals, never Inbox or notifications
([choice 2](hub-two-people.md#what-the-maintainers-decided)).
The picker offers all eligible repositories, including
permitted extras outside the team default. An empty selection shows none.
Use stable repository IDs across renames and reverify transfers. Show a
configured repository logo, then a deterministic monogram, and no social preview
([choice 1](hub-two-people.md#what-the-maintainers-decided)). Serve images through an authorized reader with
approved origins and bounded media types and sizes. Avoid external browser
requests that expose private selections.

Apply the access filter before pagination, search, ranking, totals, manager aggregation,
notifications, reports, image lookup and direct reads. Give inaccessible
IDs the same response as absent ones. Key caches and watch cursors by
principal, organization, grants and selection revisions. On narrowing, drop
pending deliveries and reset affected watches and materialized views.
If current authority is unavailable, hide protected results until verified.
On logout revoke the session, close watches, clear private browser state
across tabs and reject late replies from the prior session. Logging out
leaves separately authorized work subject to its own consent lifetime.
Offer separate account disconnect and task stop controls.

### Assign work once

[Source observations](hub-protocol/schemas/sources.schema.json) carry a
nullable tracker assignee. They cannot establish a complete set of people
assigned directly to a pull request. The source integration should collect
initial inventory, consume authenticated events as refresh hints and reconcile
with bounded periodic reads. Record source instance, stable target ID,
assignment revision, observed time, completeness and verified account IDs.
Discard obsolete observations. A gap requires an authoritative reread.

| Observation | Personal routing and action |
| --- | --- |
| Missing, stale, partial or unresolved identity | Show a scoped waiting reason and refresh. Never infer a person from author or requested reviewer. |
| Confirmed empty | Remove personal assignment. Only separately enabled repository automation can proceed. |
| One verified issue assignee | Offer pickup for that person under the issue grant. |
| Direct pull request assignment | Route the drive to its verified assignee independently of linked issue ownership. |
| Multiple assignees | Include in each authorized inbox. Require an explicit eligible claimant before personal execution. |

Claim once per organization, source instance, repository, target and stage
across all users and hosts. Bind the attempt to the current assignment,
publisher, selected execution account, payer, consent and grant revisions.
Recheck at claim, launch and before publishing. For an attempt on a person's
own account, reassignment invalidates the old offer, stops further effects and
drains or fences outstanding work. On a shared account a finished result is
still published, unless the claim itself assigned the issue and somebody took it
away ([each moment of a reassignment](hub-two-people.md#reassignment),
[choice 4](hub-two-people.md#what-the-maintainers-decided)).
Reconcile an uncertain publication and settle its original reservation
before admitting a successor. Never transfer credentials or charges.
An executor can serve both developers without owning either identity.

My work shows eligible accounts, model, payer, remaining slots (for a shared
account only to viewers of the whole fleet,
[choice 6](hub-two-people.md#what-the-maintainers-decided)), quota,
last refresh and a safe reason for waiting. Hide other people's private
accounts. Require provider-supported personal consent on the executor,
with scoped revocation. Account freshness, monetary reservations and slot
limits follow [provider accounts](post-hub-providers.md).

### Resolve a setting

The organization Owner controls recovery and delegation. An Admin holds
only named, expiring capabilities for particular scopes. Neither role
supplies a repository approval, host grant, personal consent or service
credential. A team manager gets filtered reads only. An agent operating
for someone cannot approve, expand privileges or impersonate the person.

Proposed survey below. Locked values admit no override. Defaults allow
a valid more specific preference. Bounds intersect allowed sets and ranges.
Personal values belong only to the person. Reserved decisions stay with
the named authority. Each row names who can change it and its initial value.
Audit all administrative attempts and authorization changes with actor,
scope, source, prior and resulting revisions, safe difference, outcome and
time. Keep personal display changes private. Never log tokens or prompts.

| Setting and scope | Writer and mode | Initial value | Visibility and invalidation |
| --- | --- | --- | --- |
| Organization recovery, role grants, delegation expiry | Owner reserved | No delegated rights | Owner and grantee see scope. Revoke dependent sessions and edits. |
| Sign-in issuers, membership and session lifetime | Owner locks trust, scoped Admin bounds duration | Configured issuers only | Members see methods and own expiry. Suspend invalid credentials. |
| Directory mappings for assignment | Delegated Admin with reviewed evidence | Unmapped | Subject and authorized operator see status. Invalidate routing on change. Mapping never grants personal consent. |
| Personal identity links and account consent | Person only with verification | Unlinked | Self sees proofs' status. Stop dependent actions. |
| Repository enrollment, publisher and write targets | Repository and host reserved within Admin bounds | No implicit publication | Authorized operators see binding. Fence writes. |
| Group membership, team scope and management reads | Delegated Admin locks or bounds | No inherited management | Members see own scope. Recompute descendants and totals. |
| Working set, layout, bookmarks and read state | Team default selection, personal overrides and display | Eligible team set or explicit selection, private state | Self only. Never show or use an inaccessible entry. The stored choice may keep it, so regained access restores the view. |
| Assignment sources and claim mode | Admin locks or defaults within repository policy | Explicit claim for ambiguous work | Participants see route. Invalidate outdated claims. |
| Personal schedule, quiet hours and routines | Person reserved on host | Existing local profile | Host only. Keep [profile rules](../docs/adr/ADR-0028-a-person-profile-stays-on-the-host.md). |
| Enrollment, host owner, overlays and concurrency | Owner delegates fleet settings, host bounds resources | Local limits, no overlay | Operator and host see effective limits. Refuse incompatible changes. |
| Providers, model choices, quotas and gateway routes | Admin bounds, host and provider restrict, person selects | No personal spending route | Caller sees eligible choices and own usage. Pause on change. |
| Account, payer and spending cap | Payer authorizes, Admin bounds, person confirms | No fallback | Payer and caller see charge basis. Preserve unsettled reservations. |
| Shared library pin, tools, connectors and destinations | Repository and host reserved within Admin allowlist | Deny unapproved sends | Authorized users see allowed actions. Revalidate cached inputs. |
| Notebook audience, retention and deletion | Admin bounds, person controls private space, participants follow shared policy | Private unless explicitly shared | Filter by source rights. Hide revoked material and retain required records. |
| Notebook questions, context, model and cost ceiling | Admin bounds, person initiates, host enforces | Off until eligible | Caller sees limits. Deny stale or unaffordable requests. |
| Notifications, chat actions and outbound endpoints | Admin locks destinations and capabilities, personal subscriptions | Off | Recipient sees own subscriptions. Drop unauthorized queued sends. |
| Audit retention, exports and analytics | Owner locks minimum, delegated Admin bounds access | Administrative history retained, exports off | Authorized auditors or scoped managers only. Rebuild filtered results. |
| Merge rule grants and activation | Owner ceiling, named delegates, repository approval reserved | Disabled | Authorized authors see [rule history](post-hub-merge.md). Disable stale grants. |
| Mandatory checks, isolation and protected policy | Fixed safety rules | Always enforced | Explain denials safely. Reject attempts to weaken them. |

Resolve organization, ancestor groups, teams, repository and personal
defaults in that order. Equally specific defaults that disagree require
an explicit permitted choice. A lock must satisfy all applicable bounds,
including current external and host constraints. Conflicting locks or an
empty intersection deny use. Distinguish an absent override from one made
invalid by policy. Retain the latter as inactive, show its reason and
require a fresh choice for authorization, destinations or spend. Never
silently restore it when policy relaxes. Display preferences may reset to
a safe default. Unknown settings confer no rights.

### Apply and upgrade

Proposed operations describe behavior, pending interface review.

| Surface | Change and compatibility check |
| --- | --- |
| Configuration | Import explicit server grants as scoped constraints. Preserve local ceilings. Compare effective results before enabling a scope. |
| Storage | Add versioned policy, link, membership and preference records with scope, writer and prior revision. Commit changes with their audit record or refuse. Restore with grants suspended until reverified. |
| Permissions | Require current role and scope on every direct call. Require personal presence for consent. Reject self-delegation and edits above the caller's ceiling. |
| Client interface | Relay, command line and private Model Context Protocol clients read effective value, permitted alternatives, redacted sources, constraints, revision and denial reason. Separate personal update and scoped administration operations require expected revision. Return conflict and refetch on stale writes. |
| Caches | Include all contributing revisions and expiry. Invalidate on policy, identity or membership changes. Recheck at use even after a cache hit. |
| Host protocol | Reuse existing scoped grants, work and effect checks where the authority can verify inputs. First measure missing assignment and consent evidence. If a separated host must verify facts it cannot read, require a reviewed versioned capability binding those revisions to the attempt, with refusal by older peers. |
| Migration and rollback | Compare in read-only mode first. Enable by scope. On downgrade disable dependent actions, keep history and restrictive grants, and refuse legacy paths unable to enforce them. |

First exercise the resolver with [notebook questions](post-hub-experience.md).
An Admin permits a destination and caps cost. A person chooses an eligible
account within that cap. At execution repeat source, audience, destination,
payer, host and budget checks. Reject a direct client raising the cap, an
agent changing consent, a removed destination or a stale revision. Apply
[procedure permissions](../docs/adr/ADR-0032-procedure-permissions.md)
to procedure inputs and sends, including cached evidence.

## Build order

1. [Small organization scenarios](hub-two-people.md)
   ([#3809](https://github.com/jig-harness/jig/issues/3809)).
   Replay two people on one repository and two hosts. Switch browser users,
   revoke during a watch, inspect totals and image requests, race issue and
   pull request reassignment against publication and prove one drive.
2. [Sign-in and enrollment](https://github.com/jig-harness/jig/issues/3585).
   Verify multiple GitHub accounts, logout, suspended organization grants,
   mismatched tracker names and rejected enrollment without host proof.
3. Introduce the settings resolver with notebook eligibility. Compare the
   same client and direct requests across conflicts, stale writes, removed
   overrides and empty choices. Verify audit failure blocks administration.
4. Pilot without required teams. Exercise Okta mappings, GitHub Enterprise
   Cloud and distinct Jira projects. Reconcile missed events and reject
   cross-project leaks. Supply audited administration through scoped calls.
5. [Full adoption](https://github.com/jig-harness/jig/issues/3586).
   Test around 150 developers, nested groups and hundreds of accessible
   repositories with typical selections of 5–10. Reject cycles and stale
   membership imports. Require role-based settings screens. Support
   membership through validated files or authenticated calls, comparing
   effective access before and after moves. Verify host reassignment and
   local refusal of an overlay independently of team membership.

## Left out

Interactive team editing and an audit viewer can follow adoption. Choose
directory synchronization intervals and group conflict handling against
pilot evidence before enabling automatic imports. No changes to activation
criteria or automatic grant of access to an existing fleet are proposed.
