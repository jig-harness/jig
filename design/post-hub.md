# Expanding the hosted Hub after activation

**What problem this solves.** A developer wants to keep working through
the [Hub](../GLOSSARY.md#hub-instance) as more machines, repositories and
colleagues join. An extra machine can accidentally publish the same work
twice. A new teammate can see a private project through a count or spend
someone else's subscription. This proposal sets out what each expansion
must demonstrate before an installation relies on it.

This extends [the hub](control-plane.md) (retired plan item 49), the retired standalone dispatcher (retired plan item 33) and [plan items 42, 59, 60 and 63](plan.md). The baseline
on 2026-12-19 was the SQLite process adapter in
[main](https://github.com/jig-harness/jig/blob/b3a8d39b8/plugin/hub/process/sqlite.ts).
The [integration branch's PostgreSQL recovery log](https://github.com/jig-harness/jig/blob/746fbe1eb/packages/hub/src/recovery-log/postgres.ts)
serves a separate purpose from production workflow storage. Neither tree
proves an installation has activated. Use the
[existing build order](hosted-hub.md#build-order) and verify the private
receipts for signed publication (O3), fresh configuration (O4) and the
first authorized action (O5). The work here adds no cutover conditions.

## Build order

Deliver incrementally on main after O5. Keep the
[post-activation backlog](https://github.com/jig-harness/jig/issues/3539)
and companion issues as the work records. Each row gives the proof for the
scope taking that step. Independent repositories can progress separately.

| Stage and work | Design and acceptance |
| --- | --- |
| Solo, [registry](https://github.com/jig-harness/jig/issues/3770) first implementation and [fleet](https://github.com/jig-harness/jig/issues/3805) | [Operations](post-hub-operations.md) verifies long histories, inventories every repository, then demonstrates one authorized publisher through failover. |
| Solo, [reference reviewer](https://github.com/jig-harness/jig/issues/1725) and [native provider](https://github.com/jig-harness/jig/issues/3811) | [Move the reviewer](#move-the-reviewer) immediately on Hub and qualify a [native account](post-hub-providers.md) separately at the earliest authorized opportunity. |
| First infrastructure, [PostgreSQL](https://github.com/jig-harness/jig/issues/3584) | [Persistent service](post-hub-operations.md#prepare-persistent-service) proves drained transfer and recovery before organizational expansion. [Rolling upgrades](hub-rolling-upgrades.md) depend on these checks. |
| Small organization, [sign-in](https://github.com/jig-harness/jig/issues/3585), [routing](https://github.com/jig-harness/jig/issues/3809) and [settings](https://github.com/jig-harness/jig/issues/3849) | [Policy](post-hub-policy.md) distinguishes colleagues in one repository. Reassign work and revoke a reader during an active subscription. Verify the [payer](post-hub-providers.md) stays explicit. |
| Collaboration, [notebooks](https://github.com/jig-harness/jig/issues/3844) and optional [delegation](https://github.com/jig-harness/jig/issues/3851) | [Reports and messages](post-hub-experience.md) survive disconnects without waking workers. Separately replay [merge rules](post-hub-merge.md) without writes. Neither a message nor a rule match grants authority. |
| Pilot, [shared tools](https://github.com/jig-harness/jig/issues/3587) | [Qualify the pilot](post-hub-operations.md#qualify-the-pilot) under load with verified [bundle pins and provider access](post-hub-providers.md), private clients and audited administration. |
| Full adoption, [teams](https://github.com/jig-harness/jig/issues/3586) and [messaging](https://github.com/jig-harness/jig/issues/3588) | Exercise [nested grants and administrator controls](post-hub-policy.md) at organization scale. Test [external delivery](post-hub-experience.md) through revocation. Slack can follow in polish. |
| Polish, [analytics](https://github.com/jig-harness/jig/issues/3589) and [learning](https://github.com/jig-harness/jig/issues/3592) | [Administration and reporting](#administration-and-reporting) tests private aggregates. Trial [reviewed improvements](post-hub-providers.md) without modifying active bundles. |

## Move the reviewer

[Item 60's record](https://github.com/jig-harness/jig/issues/1726) and
[draft ADR-0027](../docs/adr/ADR-0027-jig-ships-a-reference-reviewer.md)
describe the planned standalone reviewer. Start extraction as a Hub project
as soon as solo work begins. Keep the reviewer usable without Hub.

1. With source-owner authorization, extract the generic engine and tests
   into a separate history for the planned `jig-harness/ai-review`.
   Preserve authorship and commit ancestry for retained paths, keeping
   the mapping to original commits private. Inspect every retained revision
   for secrets, ownership and organization-specific material. Stop on
   uncertain provenance. Keep settings, private fixtures and destinations
   outside the generic tree. A private start is possible. Public visibility
   and the proposed Apache-2.0 release need separate human decisions.
2. Ship the pinned GitHub Action first, then a service using the same
   interface. Give analysis a read-only snapshot, head, scope, configuration
   revision and bounded model budget. Isolate the publisher from checkout
   code and validate paths, lines and head before writing findings.
   Exercise the [drive's evidence contract](../plugin/skills/drive-pr/README.md)
   with a check, updated summary naming the reviewed commit and inline
   threads. On a clean installation verify convergence and compare costs
   and accepted and rejected findings with the existing engine on the same
   changes. Treat partial runs and stale heads as incomplete.
3. For each repository and review scope, record the active trigger, version,
   publisher identity and generation. Pause the old trigger, drain pending
   publications and reconcile outstanding heads against forge evidence.
   Verify the old trigger cannot fire before enabling the new generation.
   Where fencing is unavailable require operator confirmation of shutdown
   and revoked publication access. Reconcile missed events on restart.
   Inject a duplicate event and a lost publication reply. Look up evidence
   by repository, pull request, head, scope and revision before retrying.
   Hold ambiguous outcomes. Test a new push during the switch.
4. Maintain both services briefly for distinct scopes. Fix forward on Hub.
   Emergency handback uses the same drained transition in reverse. Track
   regressions and restart the observation period after a regression.
   Only retirement of the original source needs two regression-free weeks
   of published-build evidence and explicit human approval. Delivery,
   switching and adoption can proceed immediately.

[Managed review](hub-managed-review.md) is a later
[separate trial](https://github.com/jig-harness/jig/issues/3591).
Replace the independent trigger only after proving scheduler exclusion,
one-use payment admission and complete coverage per scope and revision.
A neutral check alone cannot establish that coverage. Leave merge authority
with the existing decision makers.

## Administration and reporting

First support team assignment by validated file or application programming
interface (API). At full adoption expose role-based settings in the
administrator interface. Later add team editing, preview of affected
members and optional infrequent dispatcher configuration through that
interface or a private Model Context Protocol client. Both submit a
versioned diff to the [same authority](post-hub-policy.md). Recompute
inherited permissions, reject cycles and stale revisions, record the actor
and return pending, applied or refused per host. A disconnected host must
acknowledge its own effective revision before the interface claims success.
Rollback submits a new revision. Test a concurrent edit and a host refusal.

Managers may compare progress, waiting work, workload and available
capacity over a named interval. First resolve the viewer's current grants,
team history and permitted measures. Filter each source row before grouping,
including the denominator and drill-down links. Exclude private conversation
content. Suppress small groups and overlapping queries where differences
could reveal an individual under the installation's disclosure policy.
Withhold comparisons if safe disclosure cannot be established. Display
missing coverage and last observation separately from zero.

Pin each paged JSON Lines export to its source snapshot, query, viewer and
grant revision. Recheck access per page and invalidate cursors and cached
results on revocation. Test that adding a hidden project changes no visible
output and that revocation interrupts an export. Keep the
[delivery calibration](https://github.com/jig-harness/jig/issues/3590),
[verification](hub-verification-assessment.md) and
[quality](hub-quality-assessment.md) trials offline until independently
validated. Leave scoring and disclosure thresholds to the analytics design.

## Independently distributed extensions

Propose a published, versioned contract in Jig with schemas, compatibility
fixtures and a minimal public example. Keep private implementations and an
optional administration and analytics application in separate repositories
and release channels. A clean core build and its tests must work offline
without private dependencies. Candidates include richer analytics, nested
teams, selected enterprise sign-in providers, audit tools, Slack, webhooks
and workload identity. Packaging must preserve mandatory authorization,
administrative evidence and recovery wherever those capabilities are used.

- An owner pins a signed module manifest declaring identity, digest,
  supported contract range, requested operations, destinations and data
  classes. Negotiate a common major version and explicit capabilities.
  Add optional fields within a major version. Require a migration for
  changed meaning. Reject unsupported mandatory fields before enabling.
- Run the module out of process. The Hub passes a request identifier,
  instance, scoped subject, policy revision, deadline and minimal authorized
  projection. Broker every effect through core permission and budget
  checks. The application uses the same viewer API. Give neither direct
  database access nor credentials for general execution.
- Audit install, enable, calls and removal without payload secrets. Stop
  calls on expiry, timeout or revocation. Keep required protections closed
  when a module disappears, including sign-in restrictions. Drain requests,
  snapshot module-owned state and test restoration before upgrading.
  Refuse downgrade across incompatible state. Exercise old and new clients,
  missing modules, duplicate effects and a forged instance identifier.

For self-hosting, the operator controls installation, offline entitlement
checks and data custody. For dedicated hosting, isolate instance keys,
storage, queues and support access per customer and rehearse independent
restore. A future shared service needs a separate tenancy design covering
tenant-bound identity, caches, jobs, quotas, deletion and backup recovery.
Require cross-tenant denial tests before sharing infrastructure. No pricing,
licence, distribution or hosting commitment follows from these candidates.

## Studies before adoption

Extend the [workload isolation research](hub-workload-identity-research.md).
Use disposable workloads and compare recovery, cost and operator effort at
the same scope. Retain the simpler option if evidence is inconclusive.

| Hypothesis | Comparison and condition for proceeding |
| --- | --- |
| Short-lived Secure Production Identity Framework for Everyone (SPIFFE) credentials reduce manual key rotation | Compare with enrolled host keys. Require verified workload isolation, automatic rotation, denial after identity loss and tested issuer recovery. |
| [WebAssembly](../GLOSSARY.md#webassembly) can isolate a portable team rule | Compare a restricted subprocess. Require deterministic replay, bounded memory and time, and denial of undeclared network and file access. |
| Agent Substrate can simplify isolated cluster execution | Compare native host supervision. Require brokered credentials, equivalent cancellation, fencing after partition and measurable operational savings. |
| Cloudflare Workers could lower the cost of a small installation | Compare one container with SQLite. Replay concurrent claims, long disconnects and export and restore under measured platform limits. Require equivalent single-writer guarantees, private connectivity and lower total cost. Defer any storage choice to a separate design. |

## Left out

These proposals do not enable a policy, migrate data, authorize a paid
trial or change the execution protocol. Each implementation must identify
the missing operation and prove compatibility before extending the wire.
