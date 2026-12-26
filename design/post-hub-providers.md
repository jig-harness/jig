# Choosing who runs a task, who pays and which tools it receives

**What problem this solves.** A developer wants to see whether their
account can run a task on a shared machine and what it will cost. A team
needs the same reviewed tools on every machine without giving a task
another person's credentials.

This proposal extends [the hub](control-plane.md) (retired plan item 49) and [plan item 59](plan.md). It builds on the
[provider account design](provider-accounts.md), [agent harness interface](../docs/adr/ADR-0026-the-agent-harness-is-an-interface.md)
and [hosted Hub](hosted-hub.md). The following controls are proposed for
incremental adoption. A supported local application alone proves neither
hosted isolation nor permission to use a subscription on a fleet.

## How it works

### Connect an account and choose a route

The administrator registers permitted destinations, models, account classes,
data restrictions, quotas and billing owners. A person connects their own
account through the native provider's approved sign-in. The host verifies
the resulting identity and entitlement. Show the person which work,
machines, destinations, model and spending bounds they are consenting to,
with expiration and a way to withdraw. Bind consent to that revision.
Neither repository access nor owning a dispatcher conveys account access.

Add scoped account status, connect, consent, disconnect and route preview
operations to the Hub's private application interface. The browser receives
a short-lived connection reference. Keep native sign-in and refresh material
in the isolated provider profile. Return an opaque account ID, permitted
models, eligibility reason, source and observation time for usage, remaining
quota and reset where known. Distinguish disconnected, sign-in expired,
policy denied, capacity busy, rate limited and unknown. Restrict personal
identity and usage to the owner and explicitly authorized roles. A colleague
can see that work waits without learning another person's balance.

| Route | Who authorizes and pays | Evidence before enabling |
| --- | --- | --- |
| Named seat | The assigned person consents. The subscription owner pays under the plan. Evaluate a Claude Team Premium seat for the pilot. | Verify the actual agreement, named operator, supported host and native login. No sharing, credential forwarding or inferred permission from seat availability. |
| Explicitly shareable allocation | Its owner grants a defined group access within a documented concurrent limit. | Verify sharing rights and local limits. Start with fixed shares. Dynamic borrowing requires [#3408](https://github.com/jig-harness/jig/issues/3408) separately. |
| Pay as you go | An authorized billing owner supplies a metered provider account and project budget. | Prove account, endpoint, model, maximum charge, provider usage reconciliation and spend stop against actual billing metadata. |
| Managed gateway | An administrator registers a LiteLLM service with an explicit project payer, upstream targets and model mapping. | Verify the provider behind each alias, approved data path, per-user and project limits, attribution and denial of unapproved fallback. Useful in pilot and required for full adoption. |

A route records account, harness, model, destination, payer, cost or usage
limits, eligible host class and policy revision. Present the selected values
before submission. Unattended work must have an explicit standing choice for
its exact scope. Apply [effective policy](post-hub-policy.md) at submission,
claim, launch and each brokered call. Any change to payer or model requires
a new authorized choice. A gateway cannot silently reroute a request.

### Run once and account for interruptions

Store a versioned decision and consent reference with the request. Bind the
reservation to work, attempt, host and route revision. Reuse the
[host protocol](hub-protocol/catalog-host-and-worker.md) for admission
and result reporting. If a host cannot establish the exact binding from
its authenticated offer and current policy, decline. Introduce a negotiated
decision reference only if compatibility tests show the binding cannot be
expressed. Never add credential material to the offer.

Before starting, the host rechecks isolation, local approval, fresh account
status, quota and grants. Use per-attempt workspaces, profile access and
output directories with no other user's home, sockets or ambient keys.
Broker metered calls through the [governed transport](../docs/adr/ADR-0021-outbound-calls-are-governed.md).
Where a native app controls calls, require enforceable launch bounds and
provider controls sufficient for the selected policy. Decline if a hard
spending limit cannot be enforced. Unknown usage remains unknown.

Reserve concurrent capacity and bounded spend separately. Record the launch
once and reconcile receipts by attempt and provider request ID where
available. An uncertain launch retains its reservation until reconciled.
Do not start a second paid attempt on timeout, lost reply or host takeover.
Record measured charges separately from estimates. A quota refusal holds
that account until fresh evidence clears it. Disconnecting revokes further
admission, closes broker access and invalidates pending decisions. Fence
delivery, terminate access through supported host controls and reconcile
in-flight charges. Report any work already sent. Signing out of Relay ends
its session and clears private views. Show continuing standing consent
separately so the person can revoke it.

[Shared slot leasing](hub-slot-pools.md) remains conditional on its own
decision and replay. Compare against the best fixed split with equal worker
reserve. Exercise the #3408 case with ceiling 14, worker reserve 2 and
host caps 10 and 8. Verify total allocations 10/4 and 6/8 while dispatch
alone stays at or below 12. Count each concurrent worker brief once.
During partition, restart and restore refuse ambiguous new capacity.
Drain back to fixed shares without ending sessions for rebalancing.

### Can a personal account move between machines?

Prefer a host-bound profile or a provider-supported delegated service.
For [#3809](https://github.com/jig-harness/jig/issues/3809), consider a
portable encrypted lease only if the provider explicitly supports that
delegation, the user consents and a trusted broker can issue short-lived,
single-purpose access bound to an enrolled host and attempt. Require
authenticated host identity, isolated key storage, expiry, revocation,
single redemption, no reusable login export and verified cleanup. Test a
stolen envelope on another host, replay after restore, revocation offline
and a compromised sibling process. A privileged machine administrator may
still observe decrypted material. Reject hosts outside the person's trust
boundary. Encryption cannot grant sharing rights. If any condition fails,
wait for the original host or request a new explicit route.

### Qualify the native Antigravity CLI

[#3811](https://github.com/jig-harness/jig/issues/3811) is immediate
adapter work where compatible with the approved release, otherwise an
early post-cutover increment. Preserve the first registry change and
activation sequence in [operations](post-hub-operations.md).

The [Google FAQ](https://antigravity.google/docs/faq/#can-i-use-antigravity-cli-headless-mode-from-another-harness-or-share-accounts)
distinguishes official headless use from proxying inference and sharing
personal entitlements. Check the [terms](https://antigravity.google/terms/)
and actual seat before enabling. Keep sign-in inside the unmodified
Antigravity command-line interface (CLI). A version or help probe, including
the reported 1.6.0 flags, establishes syntax only.

Use the supported `agy -p` entry point on an isolated Linux host with
a bounded read-only analysis, approved tool profile, deadline and validated
structured result. The trusted host records the outcome. Publication stays
with the authorized publisher. Refuse an unsupported version before claim.
Test expired login, refusal, throttling, missing usage, malformed or partial
output, cancellation and interruption after launch. After scoped activation
require a separately authorized trial on released packages recording version,
model, payer, permitted scope, expected result, actual receipt and remaining
uncertainty privately. Disable the route to stop new offers. Never migrate an
in-flight payer. Broader adoption waits for review of this evidence.

### Supply the pilot's shared tools

[One repository of shared agent scaffolding](shared-scaffolding.md) designs a smaller first
version, with rules, skills and reference texts. This section describes the full extension.

The pilot requires a configurable organization repository containing
skills, agents, commands, policies and pinned, isolated helpers (a script
or library, in any runtime) associated with each skill. Follow [the extension catalog](hub-protocol/catalog-effects-and-extensions.md)
for `scaffolding.bundles` and `learnings.loop`. A reviewed manifest maps
namespaced entries to relative paths, required runtime and dependencies,
logical connectors and each procedure's permitted operations. Reject path
escapes, duplicate names, built-in shadowing and unpinned dependencies.

Hub and repository policy pin bundle ID, repository ID, commit, digest and
role through `contextBundles[]`. The host independently verifies access
and bytes before claim. Mount read-only outside the target working tree.
The adapter exposes passive instructions and declarations in isolated
configuration. A script or library receives no authority from the mount.
Only a separately approved [procedure](../docs/adr/ADR-0032-procedure-permissions.md)
may run the pinned entry point with a matching isolated runtime, explicit
inputs, scratch output and limited effects. Never run installation hooks
from a bundle. Decline a required tool if the runtime cannot enforce this.

Map `requiredConnectors[]` only through locally approved read-only brokers.
Check before claim, at launch and on each call for that attempt. Use
`bundle-unavailable` or `connector-unapproved` as applicable. Never
fall back to a floating revision or an unapproved endpoint. Record pins
in receipts. Test a new manifest on representative repositories before
changing the approved pin. Roll back by restoring a reviewed compatible
pin for new attempts. Block revoked revisions even if cached.

## Build order

1. Qualify the native adapter with fixtures and an explicitly gated trial
   as above. Keep existing routes available for previously approved work.
2. Add scoped accounts and admission under #3809. Exercise different
   users on one executor, consent withdrawal, disabled routes, billing
   mismatch, lost receipts and an older host. Enable only proven routes.
   Disable new choices before rollback and retain unsettled receipts.
3. [#3587](https://github.com/jig-harness/jig/issues/3587) supplies the
   pilot bundle after activation. Run a skill with its pinned helper on a
   clean host, verify a clean target diff and reject tampering, missing
   runtime, connector revocation and an unauthorized script.
4. Qualify the gateway by full adoption with separate project budgets,
   overlapping demand, outage, changed alias and invoice reconciliation.
   Shared capacity borrowing remains an independent experiment.
5. [#3592](https://github.com/jig-harness/jig/issues/3592) tests advisory
   improvements offline. Filter evidence by grant before aggregation,
   predeclare coverage, agreement and added-value thresholds, and suppress
   scores on failure. A maintainer can propose a reviewed change in the
   shared repository. Adoption still requires a separate pin update.

## Left out

No implicit token transfer, subscription resale, automatic tool promotion
or provider-independent claim about plan eligibility. The installation
must verify each intended use before enabling it.
