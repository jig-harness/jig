# Building and verifying the hosted hub

A dispatcher checks permission to launch. An operator revokes that
permission and later grants access again. Can the old launch go through?
Checking whether the dispatcher has access today would let it run.
Checking which grant authorized that launch would stop it.

This chapter of the [hosted hub proposal](hosted-hub.md) makes
[formal verification](../GLOSSARY.md#formal-verification) a condition of
changing consequential protocol behavior. The developer states what must
stay true, checks the model and shows that the running code obeys the
same rule. The evidence travels with the change.

## What a change must show

Today [Jig's models](../formal/README.md) include [Lean 4](../GLOSSARY.md#lean)
proofs for delegated merge and drive leases. The drive lease examples
run against real [TypeScript](../GLOSSARY.md); the delegated-merge examples
have no replay on `hub-1.0`, where the code they ran against leaves the tree. The dashboard settlement proofs have no
such replay yet. The [hub admission model](../formal/JigFormal/HubAdmission/Model.lean)
proves parts of the [verification matrix](hub-protocol/verification-matrix.md)'s theorems 1, 3 and 4 for every
finite history of one work partition, over `OP-EFF-01`, `OP-EFF-02`,
`OP-EFF-04`, `OP-EFF-07`, `OP-EFF-08`, `OP-EFF-09`, `OP-HOST-04`,
`OP-HOST-05`, `OP-HOST-06` and `OP-ID-06`: single-use admission under the
reservation's own lease, one handoff per receipt, revocation and
incarnation fencing, lease- and host-bound renewals and releases, one
exclusivity holder across competing attempts, launch start and exit kept
separate, invocation-bound and effect-kind-specific evidence, and
settlement only from typed evidence. A launch is admitted as
`possibly-started`, stays uncertain through its runtime call, moves to
`running` only when the hub accepts `launch-started` evidence, and
settles on `launch-exited` evidence; an external write settles as
applied from `possibly-sent`. A runtime fence settles an absent launch
only before its call. A handed-off external write reaches absence only
with a verified destination exclusion and authoritative invocation
outcome evidence, and authoritative absence is refused once a launch is
recorded, so an administrator cannot classify a launch that ran as
absent. Reopening the restore fence requires every allocated
reservation to be settled, abandoned or escalated. Its
[typed examples](../formal/vectors/hub-admission.json)
have a storage replay. Bun rebuilds the authority facts and reservations from each recorded event, compares
every decision and state summary with the transition they imply, and
checks the same rules over each step. Source invalidation,
`work.result` proposals, the burn attestation's hash chain, the
coordinator fence token, client recovery epochs, the other restore-open
conditions and idempotent retries remain outside it; invocation
identifiers are assumed fresh and each recorded step is a first attempt.
On a pull request, the [Linux job](../.github/workflows/gates.yml) checks
proofs and fresh examples when the change touches an input in the catalog's
`formal-proofs` area or changes the catalog itself. Pushes run the proof job
as part of the full gate set. [CI hold](../GLOSSARY.md#ci-hold) and
[mirror runs](../GLOSSARY.md#mirror-run) skip this job.
The [Quint](../GLOSSARY.md#quint) check for delegated merge uses the
[standalone checker](../tools/formal/check-quint.sh). Contributors can replay the drive lease examples with
`bun test ./tools/formal/` without installing the proof tools.

Keep the [existing gates](../CONTRIBUTING.md#quality-gates). In continuous
integration ([CI](../GLOSSARY.md)), require every applicable row below on
the pull request, including changes to shared dependencies and adapters.

| What might break | Required evidence before merge |
| --- | --- |
| Local computation, display or argument parsing | Type checks and focused examples, plus a rendered or installed test where a user interacts with it. |
| A message, persisted record or package boundary | Regeneration checks, valid and hostile inputs, real readers and writers from the tested package set, installation outside the checkout. |
| The order of protocol steps across requests, restarts or hosts changes visible data, work or progress | A Quint model, bounded search over event orderings, deliberate faults and replay against the implementation. |
| A multi-step rule grants or revokes authority, excludes another writer, settles a decision or admits an irreversible action | Also prove the safety rule in Lean over arbitrary reachable histories and run its generated examples against the implementation. |

Classify by behavior. Changing when a browser clears revoked data still
touches authority. Isolate a [pure decision](../formal/AGENTS.md) from
storage and network calls so the same inputs always give the same answer.
For each rule, register its operation versions, source paths, model
actions, properties, proof names where required, replay tests and owners
in a checked index under `formal/`. Require a mapping for every transition
and a reason for a change that leaves its model unchanged. Reject missing
entries, stale references and unclassified operations.

Use the [shared protocol package](hub-interfaces.md#one-definition-for-each-message)
for internal calls too. Take types, validators and
[generated chapters](../docs/adr/ADR-0020-protocol-chapters-are-generated-and-gated.md)
from the same versioned declarations. Type-check each replay adapter
against `packages/protocol` and validate its inputs and results at runtime.
Keep the model's decision independent of the production function.
A shared implementation could agree with its own bug.
The same holds for tests of the contract itself. The
[independent contract cases](hub-contract-cases/README.md) are written
by hand from the protocol and workflow documents, not generated. Each
states the request, caller, expected reply, state change and forbidden
effects, and the suite shows that a deliberately changed grant, field
type, refusal or transaction outcome fails its matching case. The
[test-only controller inventory](hub-controllers/README.md) maps every
operation to its boundary, owner, batch and the evidence it still owes. Its
skeleton answers with recorded messages, so it is never evidence for the
server's own handlers.

Before publishing, check [names](hub-interfaces.md#field-names-and-operation-names)
in schemas, generated chapters, client bindings and examples. Fail if
two fields, operations or generated names collide in the same scope.
Run each valid example through installed readers and writers. In a
closed object try `work_id` alone and alongside `workId`. Require
refusal in both cases. Separately, verify that an opaque map key
survives unchanged.

The [evidence review](hosted-hub.md#evidence-before-generating-validators)
applies these tests to proposed contract changes. For example, replay
a charge from two reporters and then a correction. Only the corrected
amount may contribute, once. A real retry with a distinct charge must
still count. For proposed [managed review](hub-managed-review.md),
try to satisfy a required review with a partial result for the right
revision or a complete result for a superseded one. Both must fail.
Check the [worked replay](hub-storage/evidence.md#replay-example) and
[summary-only responses](hub-managed-review.md#before-generating-validators)
against the proposed messages. In implementation tests, interrupt a
paged response and change the inventory before retry. Neither a partial
page set nor a stale continuation may authorize a write.

A proof about accounting or admission cannot establish that a score
estimates complexity well or that a reviewer found every defect.
Evaluate [verification coverage](hub-verification-assessment.md) against
an independently prepared inventory of claims and evidence. Evaluate
[change quality](hub-quality-assessment.md) separately against confirmed
defects. Neither advisory assessment can replace a required check.

## Which rules to prove

Model the state before and after each step, including failed writes,
duplicate and reordered messages, cancellation and restart. Split steps
where another actor can intervene. Record what the model assumes about
clocks, storage and other services. Test each assumption at its adapter.
Refuse the operation where a required guarantee cannot be enforced.

| Boundary | Rule to check | Deliberate fault the check must catch |
| --- | --- | --- |
| [Instance boundaries](hub-data.md#instance-boundaries) | Reads and effects stay within the authenticated instance and current grant. | Share an answer cache across hubs keyed only by caller and work ID. |
| [Access](hub-interfaces.md#changing-access-across-partitions) | Admission requires the checked grant revision to equal the enabled revision in the deciding partition. Confirm revocation only after all affected partitions close. | Check only whether some grant is enabled. |
| [Scheduling](hosted-hub.md#what-makes-work-eligible) | An older evaluation cannot publish eligibility or clear a newer pending generation. | Check the generation only when clearing pending. |
| [Publication](hosted-hub.md#who-may-publish) | At most one attempt holds a shared source branch. Each permission admits at most one handoff for its bound operation. A counted release authorization admits at most one more re-run of each covered run at its pinned attempt. | Allow a rival after lease expiry while a send is unresolved. |
| [Recovery](hub-data.md#storage-and-retention) | A restore preserves every outstanding obligation or stays paused. A late result cannot settle a later attempt. | Resume on a higher authority generation despite a gap in the independent log. |
| [Dependency recovery](hub-resilience.md) | Only the current, unexpired probe lease can settle the hold in its recovery epoch. | Deliver an old success after a restart, restore or replacement lease. |
| [Decisions](dispatch-dashboard.md) | An answer applies only to its own occurrence. An answer racing expiry yields at most one terminal outcome. | Reuse an answer for the next occurrence. |

Use Quint with Apalache to check all paths within declared limits. Name
the actors, possible values and step bound for each run. Include a path
that completes useful work and show the bound reaches each deliberate
fault. Report sampled runs separately. In Lean, prove the rule initially
and show every transition preserves it. Keep the [proof rules](../formal/AGENTS.md)
against placeholders and added axioms. State any finite domains even
when the proof has no length bound.

These [methods](https://quint.sh/guides/formal-verification-tools) establish
properties of the model. Replay checks only the cases it executes.
It cannot establish that the implementation always matches the model.
A safety proof alone says nothing about eventual completion.
For progress claims, state which actors must eventually run and which
services must recover. Test deadlines and starvation under load.

## How to replay a failure

A small Quint experiment on 2026-12-16 modeled one host, one partition
and a delayed launch. Checking only for enabled access admitted this
stale launch in six steps.

1. Check access under revision 1 and pause the launch.
2. Block new admissions in the directory.
3. Disable revision 1 in the partition.
4. Confirm revocation.
5. Issue and enable revision 2 for the same host.
6. Resume the launch with revision 1. The faulty check accepts it.

Comparing revisions prevented that failure through eight steps in this
model. It covered neither crashes nor message delivery. The hub
admission model above now covers the same stale-revision race, crashes
and message delivery, and its examples record the refusal. What remains
is implementation replay: the [joined gate](../GLOSSARY.md#joined-gate)
already runs the refused launch against the real partition transaction and
expects refusal and zero launches. The storage replay of that case stops
after the refusal. The recorded case marks the next claim as owed, so
storage replay has no evidence that a fresh request under revision 2
succeeds. The [contract subject](../GLOSSARY.md#contract-subject)
replays the whole case, which is no evidence for a real handler. A
replay through the server's request handlers is also due.

<details>
<summary>Reproduce the grant experiment</summary>

Save this example as `hubRevocation.qnt` in a temporary directory.
Each action represents one indivisible step. Only revision 1 can issue a
ticket. Reissuing access changes the directory and partition together.

```quint
module hubRevocation {
  type State = { directory: str, enabled: int, ticket: int, staleLaunch: bool }
  var s: State
  action init = s' = { directory: "active", enabled: 1, ticket: 0, staleLaunch: false }
  action other = any {
    all { s.ticket == 0, s.directory == "active", s' = { ...s, ticket: 1 } },
    all { s.directory == "active", s' = { ...s, directory: "revoking" } },
    all { s.directory == "revoking", s.enabled == 1, s' = { ...s, enabled: 0 } },
    all { s.directory == "revoking", s.enabled == 0,
          s' = { ...s, directory: "revoked" } },
    all { s.directory == "revoked", s' = { ...s, directory: "newGrant", enabled: 2 } },
    s' = s,
  }
  action consume(checkRevision: bool): bool = all {
    s.ticket == 1,
    s.enabled != 0,
    not(checkRevision) or s.enabled == s.ticket,
    s' = { ...s, ticket: 0,
           staleLaunch: s.staleLaunch or Set("revoked", "newGrant").contains(s.directory) },
  }
  action step = any { other, consume(true) }
  action checkEnabledOnly = any { other, consume(false) }
  val noStaleLaunch = not(s.staleLaunch)
}
```

With Bun, Node.js and Java 21, run the bounded check. Expect success.
Run it again with `--step=checkEnabledOnly --out-itf=counterexample.json`
appended. Expect a violation and inspect the resulting sequence of states.

```sh
bunx --package @informalsystems/quint@0.35.0 quint verify hubRevocation.qnt \
  --backend=apalache --apalache-version=0.62.4 --max-steps=8 \
  --invariant=noStaleLaunch
```

</details>

The example illustrates the race. Its safe model disables the sixth
step, so a sequence of states alone cannot replay the refused request.

For a push, model permission consumption, receipt delivery, the durable
local record preventing reuse, transport handoff and outcome separately.
No database transaction spans the hub and a remote process. Lose the
receipt and expect no handoff. Deliver the same receipt twice and expect
only one handoff. Lose the reply to that push and restore an older backup.
Expect a durable **possibly sent** record, blocked reassignment
and no second push, even after lease expiry. Keep the block until the
[source and sender evidence](hub-reliability.md#when-to-call-again)
settles the attempt. A missing log entry must keep recovery paused.

For implementation replay, capture an ordered list of attempted actions
with stable identifiers, arguments and controlled inputs such as time,
delivery order, random choices and crash points. Include refused calls
that leave state unchanged. Feed those inputs back through the safe
model to compute the expected decision, next state and effects at every
step. Model refusal explicitly. An unexplained disabled action or
unchanged state cannot stand in for refusal. Use a faulty model's
counterexample only to supply inputs. When both Quint and Lean cover
the rule, execute the same cases against the proved transition and
block on disagreement.

Replay those inputs through the real TypeScript handlers, SQLite and
separate processes with a controlled external peer. Compare each reply,
stored state and effect to the safe model. Reject unknown or skipped
steps. Break the implementation guard independently and require replay
to catch that fault. A checker crash or an empty trace cannot count as
finding it. Keep reproducible cases in the ordinary Bun suite and
check them against fresh model output in CI.

### Checking storage adapters

Extend the [storage contract tests](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/storage/__tests__/contract.ts)
with the same inputs, races and failure points on each real engine.
Replay the same model traces against each adapter and compare allowed
outcomes, durable records, externally visible effects and refusals.
Test migrations, interrupted transfers and recovery from backups.
A proof assumes an atomic operation. Use independent connections and
process failures to check that each database actually provides it.
Apply these checks to the [stage 3a prototype](hub-data.md#database-design)
for its selected operations. Require full coverage before supporting
an adapter.

Give two isolated instances identical local user, host, work and
request IDs. Submit the same key in each and require separate receipts.
Swap credentials, cursors, signed deliveries and backup images.
Expect refusal without disclosure or effects. Revoke a grant with a
read and a claim pending in one instance. The other must continue
unaffected. Point both at the same real branch and verify only its
[authorized coordinator](hosted-hub.md#who-may-publish) may admit a write.

Give each instance its own destination repository linked to the same
tracker assignment. Race first activation at the tracker. Require one
binding and at most one launch. Pause the winner after its source
check, transfer the binding and resume the stale admission. Expect
refusal. Repeat with an admitted send whose result is unknown. The
transfer must wait.

Force a database rollback after a confirmed recovery log append.
Recover the original sequence once before allowing a fresh attempt.
Check that a duplicate cannot issue a second permission. During
transfer, broaden one grant while preserving its key, revision and
row count. Repeat by dropping a stop older than the retained log.
Neither destination may activate.

## Which tests can go

A proof and its replay may replace a table of unit tests for the same
pure decision. Map each retired assertion to the theorem and a replay
that exercises the production branch. Show that the same deliberate
[mutation](../GLOSSARY.md) still fails. Keep any case with distinct
coverage and preserve every required gate and regression guarantee.

Before retirement, extend the [compiled proof check](../tools/formal/check-formal.ts)
beyond `sorryAx`. Record the expected theorem type, allowed assumptions
and dependencies with each property. Check the type during compilation,
reject unapproved axioms in compiled dependencies and require review
for any change to these obligations.

Keep negative tests for malformed or oversized input, wrong signatures,
expired access, stale revisions and corrupt records. Check that rejection
changes no protected state and advances no cursor. Keep end-to-end tests
with installed packages, real browser reconnects, crashes, migrations
and [cutover comparisons](hosted-hub.md#proving-parity-before-the-cutover).
Test the [selected package set](hub-interfaces.md#one-definition-for-each-message)
after removing temporary ports. Require refusal for a stale client,
wrong digest or missing operation. Confirm retained obligations
survive migration. Old fixtures establish a comparison baseline only.

## How to build and release

Use [Bun workspaces](https://bun.sh/docs/pm/workspaces) for the split
packages, one installer and one frozen lockfile for that workspace.
Run a pinned [Turborepo](../GLOSSARY.md#turborepo) behind `bun run gates`.
Declare [task dependencies and outputs](https://turborepo.dev/docs/reference/configuration)
in `packages/turbo.json`. Run `generate` before each consumer's `typecheck` and
`build`. Feed built packages into `install-test` and fresh results of
`prove` and `model-check` into `replay`. Keep build and proof tools out
of shipped packages.

Combine package dependencies, the rule index and
[Jig's change areas](../.config/change-areas.yaml). Take the union
of mappings and dependencies at the base and candidate revisions,
including old paths on moves and deletions. The required `gates` check
must reconcile required, selected and completed evidence. A removed
obligation needs a replacement or a justified retirement. An unexplained
omission fails even if the full candidate suite passes. Test this by
moving a handler and dropping its proof mapping.

When scope is uncertain, run everything. Compare selection with full
runs on the same commits. Compare clean and cached artifacts byte for
byte. Record missed tasks, elapsed time with cold and warm caches and
the slowest chain of dependent tasks. Require a
protocol edit to reach every consumer and a display edit to leave the
harness artifact unchanged.

Cache only deterministic, non-sensitive outputs and logs. Include source,
generated inputs, lockfile, tool versions, platform, configuration and
relevant environment values in the key. Isolate untrusted builds.
Disable [caching](https://turborepo.dev/docs/crafting-your-repository/caching)
for live checks, secret-bearing tasks, release verification, signing and
publication. Keep each Bun command runnable without the task runner.

Pin and verify the checkers and their dependencies. Bound each required
job. A missing tool, timeout, inconclusive result, unexpected skip or
stale output blocks the change. Run larger populations, deeper searches,
restore drills and [load tests](hub-data.md#deployment-and-acceptance)
nightly and on release candidates. Require passing release evidence
for the exact candidate. Record source commit, tool and input digests,
bounds, checks and selected package digests. Promote only the
[immutable bytes that passed](../docs/adr/ADR-0004-change-notes-released-after-the-merge.md).

### What exists today

One root workspace (`packages/*`, one `bun.lock`) and a pinned Turborepo
run the checks implemented today on [stand-in packages](../packages/README.md):
an internal protocol, the harness, hub, app, dispatcher and integration
packages, a map of release lines and proof obligations, and a
dispatcher handler with a replay. `bun run packages`
([how it works](../tools/packages/README.md)) is a heavy stage of
`bun run gates`. It:

- selects from the base and the candidate, and runs everything when the
  scope is uncertain;
- reconciles required, selected and completed evidence;
- enforces the cache policy, checks the release lines, and fails a build or
  typecheck that reads a file outside its package and declared dependencies
  (or an ignored file the key does not hold), or a replay whose tests import
  one;
- installs each artifact outside the checkout and runs it with network
  access, shells and workers denied. This checks Jig's own artifacts. It
  is not a sandbox.

The hosted hub contract is declared once in `packages/protocol`
([how it works](../packages/README.md#the-hosted-hub-contract)), and its
`generate` step writes the schemas, the validators compiled ahead of time,
the types and the chapters. `bun tools/design/verify-hub-contract.ts`
holds the declarations to the frozen schemas and runs the fixtures, the
trace examples and hostile samples derived from them through both the
reviewed schemas and the generated validators, which must agree.

Review covers what the checks cannot judge: which release line a package
belongs to, the quality of a replay's assertions and its case counts.

Bounded [Quint](../GLOSSARY.md#quint) models of the required rules exist
under `formal/quint/hub/`, registered with their operations, transitions,
assumptions, bounds, seeded faults, owed proofs and owed replays in
`formal/hub/index.json`. `bun tools/formal/check-hub-models.ts` rejects
missing mappings, moved or changed models and operations, timeouts and
inconclusive runs, and records a run with tool versions, model digests,
bounds and counterexample traces ([how to run it](../formal/README.md)).

`bun tools/formal/check-hub-replay.ts` replays the same recorded Lean and
Quint cases through the test-only contract subject and the real SQLite
storage. At each step a layer replays, it compares the decision, the served
state, what survives a crash and the step's effects, except what that layer
declares it cannot observe, and it proves that each seeded fault is caught,
including by the storage with one guard broken. A restore in a case is a
real recovery of a copied database, and admissions open by storage's own
rule. Where storage must refuse what the model accepts, the gate
[declares a boundary](../GLOSSARY.md#declared-boundary) and stops the case
there: storage does not sign a receipt once the reservation's grant
revision is no longer the host's enabled one or its lease is no longer the
current lease, and it does not
settle or escalate an effect for a host whose grant is revoked, which is an
open disagreement with the model
([every boundary in full](../formal/README.md#replaying-the-same-cases-through-every-layer)).
A case that reaches an operation without an adapter is reported as partial,
with the issue that owes it. A pass covers the contract stand-in and storage,
not the server's handlers.

The recovery and dependency recovery rules also have replays against SQLite
storage under `tools/formal/hub-recovery-replay/`
([how they work](../formal/README.md#replaying-the-recovery-rules)). The
recovery replay keeps the log in a separate process, kills that process and the
Hub's around an append, and expects one outcome. The
[recovery gate](../tools/packages/README.md#recovery-gate) runs both replays
together with a restore drill of the installed Hub, also on PostgreSQL.

The branch serves host enrollment
and viewer identity, webhooks and private intake, offers, claims, leases,
effect reservation, consumption and settlement, work results, and viewer
reads and commands, including retry. Joined handler replay is still due, as recorded in
the [coverage map](hub-controllers/coverage.md).

Remaining work includes the `prove` task, release verification, signing
and publication,
and the nightly measurements of missed tasks, cold and warm times and
the slowest chain.
