---
title: "Workload identity and isolated execution — research note"
type: research-note
status: draft
date: 2026-12-17
---

# Workload identity and isolated execution

A reviewer pauses while waiting for a model. Someone revokes its assignment,
then the runtime restores the reviewer from a checkpoint. The process can
still be genuine and its findings useful. Who may publish them now?

## Question

After [hosted hub](hosted-hub.md) cutover, could an organization verify
which software did the work and safely run more agents on shared machines?
This study informs [enterprise authentication](hub-enterprise-auth.md)
and [managed review](hub-managed-review.md). It adds no cutover dependency,
protocol field, deployment requirement or scheduled implementation.

## Context

Keep the [worker boundary](hub-protocol/catalog-host-and-worker.md#boundary-5-plugin-harness-and-worker).
The dispatcher gives an isolated worker a bounded snapshot and accepts
proposals. A trusted publisher checks the current revision, grants and
[permission for the specific action](hub-protocol/catalog-effects-and-extensions.md#boundary-6-consequential-actions).
For the paused review, reject publication under the revoked assignment.
Treat any previously submitted action with an unknown outcome as a matter
for reconciliation before trying again.

Keep these questions separate in the audit record. Use existing identifiers
where available and take evidence from the trusted component that observed it.

| Question | Evidence to correlate |
| --- | --- |
| Who requested or delegated the work? | Human or service principal, applicable policy and grant revision |
| Which software connected? | Verified [workload identity](../GLOSSARY.md#workload-identity), issuing trust domain and enrolled host incarnation |
| Which agent ran? | Protected procedure, role, model, tools and image or module digests |
| Which run produced this artifact? | Runtime instance identifier, [work order](../GLOSSARY.md#work-order), attempt, authority generation, input revision and output digest |
| What actually happened? | Authorized action, durable receipt, observed result and recorded usage |

Keep credentials out of evidence. A valid certificate alone establishes
neither review quality nor independence from the author. Check separation
of accounts, permissions, processes and publication paths.

## Options and evidence

These are documentation findings. No runtime was benchmarked for this study.
The choices address different problems and can be evaluated independently.

### Authenticate trusted services

Keep [enrollment and signed requests](hub-interfaces.md#registering-a-dispatcher)
as the baseline. For organizations with a workload identity service, test
[SPIFFE](https://spiffe.io/docs/latest/spiffe-about/overview/) certificates for
mutual [Transport Layer Security](../GLOSSARY.md#tls) between the hub and a
dispatcher, private connector or review publisher. Try SPIRE, a SPIFFE
implementation, as one issuer. Budget for issuer availability, trust
distribution, rotation and operator recovery.

Bind the verified peer name and trust domain to an approved enrollment.
Require both checks wherever enabled. Preserve request signatures, nonce
checks, revocation, incarnation fencing, recovery epochs and replay rules.
Certificate renewal must never renew a lease or revive a revoked enrollment.
Keep the [credential delivery socket](https://spiffe.io/docs/latest/spiffe-specs/spiffe_workload_api/)
and private keys outside worker access.

[SPIRE's Unix checks](https://github.com/spiffe/spire/blob/main/doc/plugin_agent_workloadattestor_unix.md)
can see a user, executable path and binary digest. Two scripts run by the
same interpreter under the same account can match all three. Test separate
protected services or isolated guests. A host certificate cannot prove which
script ran. [SPIFFE assumes isolation between workloads](https://spiffe.io/docs/latest/spiffe-about/spiffe-concepts/).

### Run a full coding environment

Keep the local isolated process as the comparison for work requiring a shell,
Git, compilers and native tests. For a fleet with many idle sessions, compare
the cost of keeping workspaces alive with a cluster that can suspend them.

[Agent Substrate](https://github.com/agent-substrate/substrate) documents
isolated actors, checkpointing and network mediation. Its
[security guide](https://github.com/agent-substrate/substrate/blob/main/docs/security/security.md)
describes short-lived SPIFFE certificates per actor and credential injection
outside the guest. Verify what an independent receiver can authenticate.
Bind the runtime's unique actor identifier to the attempt at launch. Reject
an actor recreated under the same name. Require a fresh check on resume
even when the actor identifier survives.

[Agent Executor (AX)](../GLOSSARY.md#agent-executor) adds [declarative tasks,
workspaces, gateways and models](https://agentexecutor.io/) above that runtime. Its
[roadmap](https://github.com/google/ax/blob/main/docs/roadmap.md) lists
task identity as future work. Its [security policy](https://github.com/google/ax/blob/main/SECURITY.md)
reports an unauthenticated management interface without authorization and
no tenant isolation between its resource groupings. Restrict any trial to
a disposable, single-trust environment. Disable debugging, deny guest access
to management and allow only a trusted launcher to choose manifests. Recheck
those properties against a pinned release before adoption.

Both options introduce another scheduler. Keep admission, budgets, retry
decisions and settlement with Jig. An allowed destination can still receive
an unauthorized write or a second paid request. Restrict outgoing requests
to approved operations through a trusted broker that checks each admission.
Give guests no independent path to providers or publication.

### Run a bounded tool

Try [WebAssembly (Wasm)](../GLOSSARY.md#webassembly) for a team-supplied
diff classifier or review evidence parser. Give a fresh module only bounded
input and collect a validated result. Start without directories, network,
environment, secrets or a shell. Attribute the call to the trusted runner,
the approved module digest and its invocation. A shared runner credential
cannot identify a module by itself.

[Wasmtime](https://docs.wasmtime.dev/security.html) supports explicit file
access grants through the WebAssembly System Interface (WASI). Limit memory,
instruction budget and output. Apply a separate deadline to host calls
because [instruction limits cannot interrupt blocked host work](https://docs.wasmtime.dev/api/wasmtime/struct.Config.html#interaction-with-blocking-host-calls).
Exposing unrestricted native commands to support a whole build would give
up much of the benefit. Compare the cost of packaging and maintaining the
module with running the same tool in an isolated native process.

Two proposals suggest useful tests. The [supervision example](https://sriram-narasim.medium.com/server-side-wasm-the-motherboard-of-agentic-ai-27be7e86ae35)
motivates restarting a failed parser without losing other findings. Limit
automatic restarts to pure computation. The [sandbox comparison](https://zylos.ai/research/2026-03-12-wasm-sandboxing-ai-agent-runtime-isolation/)
suggests measuring how much access each tool actually needs. Treat published
performance figures as hypotheses until measured on the same workload.

### Extend Delivery Unit scoring with Wasm

An organization may want a scoring rule that a table of weights cannot
express. Keep the [declarative scoring trial](hub-delivery-units.md#a-candidate-scoring-policy)
as the common comparison. After cutover, trial a separately approved Wasm
module for the organization's [Delivery Unit](../GLOSSARY.md#delivery-unit)
(DU) series. Run it offline alongside the common calculation. The change
being measured cannot supply or select its scorer.

1. Before work starts, pin the approved module bytes by digest, policy
   settings, input and output formats, arithmetic rules and runner version.
   Keep the policy outside the repository being scored.
2. The hub resolves acceptance, deduplication and attribution across linked
   items, pull requests and repositories. Once per accepted scope, pass
   only permitted additions and deletions ordered by area and kind, verified
   structural flags and the pinned settings. Omit source text, personal
   identifiers, cost and timing. Withhold scores whose required evidence
   is incomplete or ambiguous.
3. Run a fresh instance with no imports, a memory limit, an instruction
   budget and a deadline. Verify the module digest before loading it.
   Freeze integer scales and arithmetic test vectors. Round once per
   deliverable to the nearest thousandth, ties to even. Require a bounded
   integer count of thousandths of a DU and a breakdown by approved factor.
   Reject overflow, negative scores and inconsistent breakdowns. On failure
   or disagreement between identical replays, withhold that series and
   record why. Never substitute zero or the common score.
4. Bind the result to the module and policy digests, runner, input digest
   and evidence revisions. Replays must preserve history without counting
   the delivery twice. Label corrections and policy changes. Apply the
   [same access and retention rules](hub-delivery-units.md#what-a-team-could-see)
   to scores and breakdowns. Recompute only from permitted retained inputs.

For example, cap the test contribution at 10 weighted lines per accepted
scope. Apply the [common curve](hub-delivery-units.md#a-candidate-scoring-policy)
and the public contract multiplier of 1.25. With unit area weights, 100
implementation additions and 20 implementation deletions contribute 110
weighted lines. Each test addition contributes half a line before the cap.

| Test additions | Common weighted lines | Common DU | Capped weighted lines | Organization DU |
| --- | ---: | ---: | ---: | ---: |
| 20 | 120 | 10.000 | 120 | 10.000 |
| 60 | 140 | 10.850 | 120 | 10.000 |

Treat the cap as a test case. Require identical results after splitting
one accepted scope across pull requests, reordering inputs or replaying a
merge. A change to the cap starts a separate series. Reject a substituted
module and test exhaustion of each resource limit. Scores have no role in
scheduling, compensation, review or merge decisions.

## Recommendation

Start with the smallest experiment justified by demand after cutover.
An organization with managed identities can test a read-only connector.
An organization that needs custom scoring can replay the Wasm examples
against the common policy before exposing any score. For sustained
cluster demand, compare direct Substrate integration with AX and retain AX
only if its workspace management saves enough operational work.

Use synthetic repositories and disposable receivers. Pin versions and run
the same inputs against the local baseline. Record the following evidence.

| Trial | Required observation |
| --- | --- |
| Rotate a certificate, revoke the grant on a live connection, then lose the issuer | Rotation preserves authorized work. Revocation blocks the next action. Expiry cannot trigger a weaker authentication path. |
| Replace a worker under the same account | The replacement cannot read, publish, spend or inherit authority from the prior attempt, and the prior worker cannot read the replacement's snapshot or credentials. |
| Recreate an actor with the same name | The new actor does not satisfy the old actor's identity or inherit its authority. |
| Resume after reassignment | A stale result cannot satisfy the new attempt or recover authority from its prior assignment. |
| Present a copied credential after reassignment or restored enrollment | A copied token is refused. A copied token and private key are treated as compromise until the enrollment is revoked; neither can authorize the new worker or restored enrollment. |
| Lose a reply after an action and restore the checkpoint twice | Reconcile the original invocation. No duplicate charge or publication. Hold an uncertain result. |
| Supply a hostile module and malformed output | Deny undeclared access, bound resource consumption, stop blocked calls and reject invalid results. |
| Replay identical workloads at increasing concurrency | Compare startup and resume latency, peak memory, storage, cost per completed task, failure rate and operator effort. |

Reject any option that weakens isolation or recovery. Adopt only for a
measured benefit or an explicit organizational requirement. The outstanding
questions are which identity survives each restore, how much infrastructure
teams will operate and whether suspend savings exceed checkpoint costs.

## Decision status

Informational. Any change to trust, worker transport or recovery needs
separate design review and a decision before implementation.
