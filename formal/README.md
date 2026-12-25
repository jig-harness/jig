# Formal Verification Models

Machine-checked [Lean 4](https://lean-lang.org/) specifications for Jig's
highest-stakes state machines and safety boundaries. The drive-pr lease model
carries executable conformance vectors replayed against the TypeScript
implementation; the delegated-merge models (Lean and Quint) are models only,
because the dispatcher merge code they model and the harness that replayed it
left `main` with the hosted Hub's merge; the released
[`v0.442.5`](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/dispatch/)
plugin holds that merge code as released; the
park-settlement models are design-level proofs of
[design/plan.md §42](../design/plan.md#42-the-dispatch-dashboard-one-place-to-watch-and-steer-the-line)
with no runtime replay of their own. The hosted-hub admission model emits
typed examples that Bun checks by rebuilding the authority facts and
reservations from the recorded events, comparing each decision and state
summary with the transition they imply and checking the same safety rules,
and the [joined replay gate](../GLOSSARY.md#joined-gate) runs the same cases
through the test-only [contract subject](../GLOSSARY.md#contract-subject) and
the real SQLite storage (see
[Replaying the same cases through every layer](#replaying-the-same-cases-through-every-layer)).
Working rules
for sessions editing this tree live in [AGENTS.md](AGENTS.md).

## Why these models live here

Most of Jig's code is tested directly with Bun unit and integration suites.
A small core of Jig's delivery line — delegated merge admission, crash-recovery
interlocks, and multi-host settlement protocols — carries distributed or
irreversible safety invariants whose corner cases are hard to exhaust with
example tests alone.

Each Lean model uses only Lean 4's standard library (`Init`, zero external
packages), compiles in a few seconds, proves its safety invariants for all
reachable traces and inputs without bounded-depth limits, and never ships in
the `jig` plugin ([ADR-0001](../docs/adr/ADR-0001-bun-typescript-toolchain.md)).

## What is verified

| Model | Targets | Key proved invariants |
|---|---|---|
| [DelegatedMerge/Policy.lean](JigFormal/DelegatedMerge/Policy.lean) | [ADR-0030](../docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md), `merge-policy.ts` and `merge-policy-checks.ts` of the standalone dispatcher in the released [`v0.442.5`](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/dispatch/lib/merge-policy.ts) plugin | Admission requires unpaused host, certified pinned head, same-repo default branch, zero unresolved threads, no hold or HITL labels, readable tracker/files, no protected or workflow paths, trusted required checks, reviewer check pass, and fail-closed ambiguous app-check ordering |
| [DelegatedMerge/Journal.lean](JigFormal/DelegatedMerge/Journal.lean) | `merge-journal.ts`, `merge-pause.ts` and `tick-merge.ts` of the standalone dispatcher in the released [`v0.442.5`](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/dispatch/lib/merge-journal.ts) plugin | No second arm while pending; sent or crashed targets are permanently fenced across restarts and operator stop-file removal; failed `merge.pause` writes keep the host blocked; attempts stay bounded at 3 in total (the first attempt plus two retries); `refused` and `mismatch` never coexist under the act lock; interlock releases only after an acknowledged stop |
| [DrivePr/LeaseFencing.lean](JigFormal/DrivePr/LeaseFencing.lean) | [liveness.ts](../plugin/shared/liveness.ts), [lease-records.ts](../packages/harness/src/skills/drive-pr/lib/state/lease-records.ts), [lease-tree.ts](../packages/harness/src/skills/drive-pr/lib/state/lease-tree.ts), [lease-admission.ts](../packages/harness/src/skills/drive-pr/lib/state/lease-admission.ts), [lease-fence.ts](../packages/harness/src/skills/drive-pr/lib/state/lease-fence.ts), [stop-ownership.ts](../packages/harness/src/skills/drive-pr/lib/state/stop-ownership.ts) | Stored generation and revision values stay below the model's next counters (a bound, not strict monotonicity; production tree revisions are random equality tokens); superseded and regressed generations fail `sameAdmission`; dead verdicts are always stale while unexpired foreign/unreadable verdicts fail closed; live foreign trees block claims (atomic in the model only: production claims the tree first and compensates on refusal); `rollbackTreeLease` never clobbers a later sibling's revision; the named-PR `refuseLiveRivals` subset of `assertRemoteMutationAllowed` refuses any live rival (the all-PR scan, database-instance check and lock hold are not modeled) without trusting `isRecycledPid`; `isRecycledPid` requires strictly earlier valid ISO timestamps; operator stops, with the ledger enabled, require actor-matching published ownership (clone and takeover checks are assumed, and `DRIVE_PR_LEDGER=off` stops are outside the proof); claim transitions model write-producing claims by identified callers, with the no-write fast path and sessionless deferral outside the model, and `isRecycledPid` assumes its timestamps are parsed valid tokens |
| [ParkSettlement/ExpiryFence.lean](JigFormal/ParkSettlement/ExpiryFence.lean) | [design/plan.md §42](../design/plan.md#42-the-dispatch-dashboard-one-place-to-watch-and-steer-the-line) | Pending expiry activates only after the compatibility fence is on and in-flight legacy writers drain; at most one terminal outcome per occurrence; immutable atomic fence winner; occurrence-bound answer isolation; crash recovery preserves authoritative shared state |
| [ParkSettlement/GrantRevocation.lean](JigFormal/ParkSettlement/GrantRevocation.lean) | [design/plan.md §42](../design/plan.md#42-the-dispatch-dashboard-one-place-to-watch-and-steer-the-line) | Stale revision confirmations, superseded handshake generations, and retired authority instances are always rejected; expired laptop grants hide all rows (including offline); expired hub grants hide all hub-backed rows; every visible row satisfies live dual-authority scope and expiry |
| [ParkSettlement/AuthorityEpoch.lean](JigFormal/ParkSettlement/AuthorityEpoch.lean) | [design/plan.md §42](../design/plan.md#42-the-dispatch-dashboard-one-place-to-watch-and-steer-the-line), [design/dispatch-dashboard.md](../design/dispatch-dashboard.md#the-source-feed-from-a-host-to-a-dashboard) | An attestation recording an older epoch than the current one (`att.epoch ≤ s.currentEpoch`) is rejected after a handoff, and the replay check binds its host to that epoch's authority record; delayed replay of accepted settlements survives arbitrary later handoffs; accepted settlements are unique and never replaced; incomplete reads, scope invalidations, `history-pending`, and `history-exhausted` never settle an occurrence |
| [HubAdmission/Model.lean](JigFormal/HubAdmission/Model.lean) | [design/hub-verification.md](../design/hub-verification.md#which-rules-to-prove), [verification matrix](../design/hub-protocol/verification-matrix.md#2-explicit-cross-operation-lean-4--quint-obligations) (parts of theorems 1, 3 and 4, within one work partition), operations `OP-EFF-01`, `OP-EFF-02`, `OP-EFF-04`, `OP-EFF-07`, `OP-EFF-08`, `OP-EFF-09`, `OP-HOST-04`, `OP-HOST-05`, `OP-HOST-06` and `OP-ID-06` | For every finite history: `effect.consume` admits each reservation at most once and only when its checked grant revision equals its host's enabled one, its creating incarnation is live, no restore quarantine is active and the live lease is the very lease the reservation was made under (lease identifiers are never reused, and a revocation drops the host's lease) under an enabled revision, so a consume checked before a revocation and regrant is refused; replay returns `already-consumed`; a hub crash and recovery never restore the right to answer; at most one receipt, handoff and launch per reservation, however often the receipt is duplicated; a launch is admitted as `possibly-started`, stays uncertain through its runtime or transport call, moves to `running` only when `effect.reconcile` accepts `launch-started` evidence, and settles as applied only with `launch-exited` evidence; at most one attempt holds the shared branch and work-item exclusivity (including a reservation under the live lease) and at most one admitted effect is unsettled, and lease release or expiry never frees an admitted effect's exclusivity; `work.claim` is refused while a lease is live or any reservation holds exclusivity, `lease.renew` and `lease.release` bind to the lease, host and live incarnation, `effect.reserve` checks the lease's own enabled revision and acquires provisional exclusivity, and a crashed host's invocations never hand off; evidence facts (runtime fence, sender and destination exclusions, burn, authoritative absence or application) are bound to the admitted invocation, and a runtime fence is accepted only for a launch; only `effect.reconcile` with typed evidence or `admin.effect.resolve` settles an effect, a bare absence read never does, an external write settles as applied from `possibly-sent`, a host-route absent outcome means the invocation never made its runtime or transport call and never can (a burn before any handoff, or a runtime fence placed before the launch), authoritative absence applies only to an external write and is refused once a launch is recorded, an operator absent outcome needs a verified sender exclusion, a verified destination exclusion and authoritative absence for an external write that never launched, a destination-fenced absent external write needs both a verified destination exclusion and authoritative absence, and a settled outcome never changes; a result bound to an older invocation or attempt cannot settle a later one; reopening the restore fence requires every allocated reservation to be settled, abandoned or escalated; every refusal leaves the state unchanged. [Scenarios.lean](JigFormal/HubAdmission/Scenarios.lean) holds the named histories and negative controls, each reaching a state that breaks `ResInv` or the one-holder rule under a faulty transition |

## Protocol preconditions surfaced by the proofs

Formalizing these models surfaced concrete constraints that prose alone hid:

- **Single-writer act lock & mismatch fencing (`DelegatedMerge/Journal.lean`)**:
  safety of `recordMergeRefusal` requires the act lock so a stale process
  cannot race with `recoverMergeVerification`. Defense-in-depth in
  `merge-journal.ts` of the released dispatcher also explicitly
  fences `"mismatch"` alongside `"closed"`, `"merged"`, `"audited"`, and
  `"exhausted"` in `previouslyAttempted`.
- **Monotonic hub clock & rejecting future-dated observations (`ParkSettlement/AuthorityEpoch.lean`)**:
  for delayed replay to remain valid after a handoff closes an epoch's
  `endTime` and `maxCoverageRev`, the hub must reject reports whose `obsTime`
  exceeds the hub's clock (or whose `coverageRev` exceeds the current coverage
  revision) at acceptance time, and must never move its epoch-closing clock
  backward across a handoff.
- **Hub admission assumptions (`HubAdmission/Model.lean`)**: the proofs
  hold only if each hub step is one atomic, serialized work-partition
  transaction whose recovery-log append and signing are fenced, so a crash
  loses only the volatile right to answer and never a committed decision
  (the separate append and commit steps are collapsed into one atomic
  consume);
  receipts are signed and bound to their reservation and invocation; the
  host's admission journal and rollback guard never roll back, and a host
  crash ends its invocations; requests are authenticated, naming the host,
  incarnation, lease and reservation they were issued for; invocation
  identifiers are fresh and each event is a first-attempt transition
  (idempotency keys are not modeled); and every typed settlement proof the
  hub accepts is authentic (the model reads the fact a proof attests from
  the host's journal, fence, exclusions or authoritative outcome instead of
  checking a signature). Hosts, attempts, reservations and invocations
  range over all natural numbers; lease identifiers are allocated at claim
  and never reused; one partition holds one shared lease and at most one
  unsettled admitted effect; clocks are reduced
  to a lease-expiry event; each reservation records its effect kind at
  reserve (`launch` or external write), and launch and external-write
  evidence are distinct. Progress, exactly-once execution, source
  invalidation, idempotent retry, invocation reuse and implementation
  conformance are outside the model. The exclusivity proof
  rests on guards together: `work.claim` refuses while any lease is live or
  any reservation still holds exclusivity, `effect.reserve` refuses while
  any admitted effect is unsettled or a reservation is held under the live
  lease, and `effect.consume` admits only under the live lease
  the reservation was made under. A revocation drops the lease held under
  the revoked host. A runtime fence settles an absent launch only before
  its call; a handed-off external write reaches absence only through a
  verified destination exclusion and authoritative invocation outcome
  evidence, and an administrator's absent decision needs that evidence as
  well as a verified sender exclusion for an external write that never
  launched. Reopening the restore fence is refused until every allocated
  reservation is settled, abandoned or escalated. The Hub's storage also
  reopens past a reservation that expired unconsumed: the model has no
  expiry of its own for a reservation, and `effect.consume` refuses an
  expired one, so it can never start an effect.
- **Render-time expiry enforcement (`ParkSettlement/GrantRevocation.lean`)**:
  enforcing `clock < expiry` at render/read time (not only on grant-change
  callbacks) guarantees bounded revocation even when an offline client resumes
  with an unreachable front.

## Replacing a test with a proof

A proof covers the model. A replay must also exercise the production branch
that the retired assertion checked. Keep tests with distinct coverage and
follow [Which tests can go](../design/hub-verification.md#which-tests-can-go).

Before retiring an assertion, add its theorem to the
[register](JigFormal/Obligations.lean). Give the expected statement as an
independent proposition. List the allowed axioms and the exact project
constants the statement and proof use directly. The compiled check compares
the elaborated statement and these dependencies, then checks axioms through
the entire dependency graph. A missing theorem or empty register fails.
The dead verdict example registers an existing guarantee and retires no tests.

For each assertion add a [retirement record](../GLOSSARY.md#retirement-record)
under its theorem. Identify the old case and expected result, the production
replay case and branch, and the deliberate [mutation](../GLOSSARY.md)
with commands and evidence showing it failed both before and after the
replacement. The checker rejects empty fields and fields containing only
Unicode whitespace. Keep the assertion and replay paths in the
[change-area catalog](../.config/change-areas.yaml) so edits to either trigger
proof review. Reviewers verify the evidence and check that any change to
the register preserves coverage.

## Running locally

Contributors without Lean 4 still run the drive lease conformance suite
against its committed vectors in under a second:

```sh
bun test ./tools/formal/
```

With [elan](https://lean-lang.org/install/) installed, compile all proofs and
verify that [vectors/delegated-merge.json](vectors/delegated-merge.json),
[vectors/drive-pr-lease.json](vectors/drive-pr-lease.json),
[vectors/hub-revocation.json](vectors/hub-revocation.json) and
[vectors/hub-admission.json](vectors/hub-admission.json) are fresh:

```sh
JIG_REQUIRE_LEAN=1 bun tools/formal/check-formal.ts --check
```

To regenerate the committed vectors after changing a Lean model:

```sh
bun tools/formal/check-formal.ts --write
```

## Checking the delegated-merge protocol in Quint

[The Quint model](quint/delegatedMerge.qnt) checks one incident on one host
with two repositories. It assumes the dispatcher holds its act lock during
the first request. The model starts at the final pull request read and
ends when the next repository can send or is blocked. It checks every
execution up to eight transitions, which covers all incident paths.
Completed paths can repeat their terminal state. The Lean journal model
above covers the longer-lived journal and acknowledgment rules.

| Checker trace | What it shows |
|---|---|
| A request reaches the forge before the intent is recorded. The process exits and another repository sends. | The transport must record durable intent before reaching the forge, so a new process can recover the intent, write the host pause and refuse the other repository's arm. |
| A reply is lost. Writing the pause file fails, the unfinished record is dropped, and another repository sends. | An unavailable pause path must keep the unfinished record across processes and refuse the other repository's arm. |
| A hold label arrives after the final read. The model still sends. | A hold visible in the final read is refused. A hold arriving immediately after that read still allows a request with the certified commit as its expected head, the race described in [ADR-0030](../docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md). |

The first two traces come from deliberately broken variants. The
third is a counterexample to a stronger hold guarantee on the baseline
model. No TypeScript replays them on this branch.

With Java 21 available as `java`, run the bounded check, which also requires
each deliberately broken variant to produce a counterexample trace whose event
order and decisive states are the ones in the table above. The script
pins Quint and Apalache and keeps their output in a temporary directory.

```sh
bash tools/formal/check-quint.sh
```

## Replaying the same cases through every layer

The branch serves host enrollment and viewer identity, webhooks and
private intake, offers, claims, leases, effect reservation, consumption
and settlement, work results, and scoped viewer reads and commands,
including retry.
The joined gate replays its cases through the test-only contract subject
and real SQLite storage, recovered over a controlled clock with an
in-memory host and network peer. It does not call the server's request
handlers; the [coverage map](../design/hub-controllers/coverage.md) lists the
handler replays still owed.

```sh
bun tools/formal/check-hub-replay.ts            # the gate
bun tools/formal/check-hub-replay.ts --json     # the same report as JSON
bun tools/formal/check-hub-replay.ts --case uncertain_bare_read --subject storage --fault bareReadSettles
bun tools/formal/check-hub-replay.ts --write    # regenerate formal/hub/replay-archive.json
bun tools/formal/generate-hub-replay.ts --check   # the recorded Quint answers match the tree; needs no Quint
bun tools/formal/generate-hub-replay.ts --verify  # run Quint again and compare it with Lean and the recording
bun tools/formal/generate-hub-replay.ts --write   # regenerate the recording
```

Lean decides every case. The Quint model in
[quint/replay/](quint/replay/hubAdmission.qnt) decides them again. It restates
the Lean model's transition, so agreement catches a slip in transcribing or
evaluating a rule, not a rule both models state wrongly.

After a case changes, regenerate in this order, because each file is checked
against the one before it:

1. the vectors: `bun tools/formal/check-formal.ts --write`;
2. the Quint recording: `bun tools/formal/generate-hub-replay.ts --write`;
3. the archive: `bun tools/formal/check-hub-replay.ts --write`.

At every step the gate compares four facets with the model: the decision, the
state the Hub serves, the records that survive a crash (read through a separate
connection) and the effects of that step (the entries appended to the recovery
log, counted in the log itself, and receipts, handoffs and launches). A layer that cannot
observe a facet for an operation, or a single field inside one, declares it. The
report prints each declaration, and an undeclared gap fails the gate. It also
prints the fields of the model's state that no layer is compared on, each with
the reason or the issue that will build it. The report also prints each refusal code a layer words differently from the model (an
alias) and each record it keeps another way (a projection). Operations a layer
has no route for are seeded from the model's earlier state, driven by the
harness, or owed by the issue that builds them; a case that reaches an owed
operation is reported as partial, with the issue.

A restore in a case is a real one. The gate opens a copy of the Hub's database
through a recovery with the reason `restore`, over the same log and clock. The
recovery must advance the fence, the recovery epoch and the authority
generation, and the replaced Hub must stop serving. Storage then opens
admissions by its own rule. It waits six minutes, and longer while a
reservation from before the restore could still be used. The model has no such
wait, so the gate moves the clock to its end and also requires a refusal one
millisecond before it. The contract subject refuses a claim or a
consumption while admissions are closed, but it has no restore of its own: the
gate gives it the model's state for those steps and reports them as not observed.

Where storage must refuse a step the model accepts, the gate declares a
[boundary](../GLOSSARY.md#declared-boundary). It requires storage's exact
refusal, no effect and unchanged records at that step, and stops the case there:

| Boundary | The model | Storage |
|---|---|---|
| Receipt withheld | After the reservation's grant revision stops being the host's enabled one (revoked or superseded), or its lease stops being the current lease (expired, released or replaced), the Hub still issues the receipt of an admission it committed before. | Refuses to sign it. The host sees a lost reply. |
| Settlement refused after revocation | A burn attestation still settles the effect of a host whose grant is revoked, and the effect can still escalate. | Refuses `grant-stale`, since a settlement or an escalation must present the host's enabled grant. The effect keeps its exclusive target, and the host can settle it once it has a new grant. |

The second boundary concerns a grant disabled on its own. The separate
`host-revocation` stage replays [Lean's revocation trace](vectors/hub-revocation.json)
against an enrolled host. The [model](JigFormal/HubAdmission/Revocation.lean)
applies revocation to each independent target. The administrator revokes
the host with one launch reserved and another possibly started. Both
escalate together. The replay compares both states and the held targets after
each administrator resolution, with no further host action.

For a disabled grant alone, the protocol catalog does not list `grant-stale` as
an answer to host settlement or escalation, so the work that builds reconciliation
([#3560](https://github.com/jig-harness/jig/issues/3560)) decides whether the
model or storage changes. Until then the gate pins what storage does now.

Each fault seeded in the model must be caught two ways: by the model (the Lean
control differs from its safe case) and by the real storage with the matching
guard broken in a temporary build. Breaking a guard can take two source edits
where a second check would refuse the step too. Faults of one layer alone must be
caught there: the stand-in's own two by the contract replay, and two broken
restores by the storage replay. One opens admissions at once, and the other
forgets the reservations from before the restore. A run catches a fault only when
its first difference is at the expected step and the answer there is the one the
fault produces, so a storage broken in another way, or a build that crashes or
times out, is not a catch.

[hub/replay-archive.json](hub/replay-archive.json) records how far each layer
replays each case and where it stops, and the failing trace of each fault beside
the passing replay of the same case. The gate recomputes it, so coverage that
shrinks shows in the diff.

A pass covers storage and the contract stand-in. It is no evidence for the
request handlers the server runs, which this gate never calls. Steps the report
shows as owed name their issue:
[#3559](https://github.com/jig-harness/jig/issues/3559) for claims and leases,
[#3560](https://github.com/jig-harness/jig/issues/3560) for reconciliation.

### Replaying the recovery rules

Two [Quint](../GLOSSARY.md#quint) rules have a replay of their own in
[tools/formal/hub-recovery-replay](../tools/formal/hub-recovery-replay/):

```sh
bun test tools/formal/hub-recovery-replay
```

`recovery.ts` runs the actions of
[the recovery model](quint/hub/recovery.qnt) against real SQLite storage, with
the recovery log owned by a separate process. `expected.ts` restates the model
without production code and gives the expected answer and state for each action.
Change it together with the model, whose digest it checks.
The traces restore an older backup, hold recovery closed while the log lacks an
obligation, send a fenced coordinator's delayed append and report a late
result. Each seeded fault of the model must also be caught when the matching
guard is broken. Other tests kill the log's process, and then the Hub's, before
and after an append commits, and require the next Hub to find one outcome.

Storage differs from the model in two ways the replay states. It commits a whole
recovery at once, so a paused Hub still holds only its backup. A refused recovery
has also used up a fence and an authority generation. These tests use a log kept in
SQLite. They do not cover a PostgreSQL log or the server's start.

`dependency-recovery.ts` does the same for
[the dependency recovery model](quint/hub/dependencyRecovery.qnt) and the stored
holds.

## Checking the hosted Hub's protocol rules in Quint

A hosted [hub](../design/hosted-hub.md) must keep a few ordering rules
whatever order requests, restarts and lost replies arrive in. Each rule from
[the verification chapter](../design/hub-verification.md#which-rules-to-prove)
has its own [Quint](../GLOSSARY.md#quint) model under
[quint/hub/](quint/hub/), written without reference to production code so a
shared bug cannot make both agree. A checked
[index](hub/index.json) ties every rule to:

- the catalog operations each model action stands for (every action needs an
  entry, and an environment event names the assumption it stands for);
- the bounds the search uses (actors, values and step count);
- the safety properties that must hold, the deliberate faults that must break
  one, and a witness run that completes useful work;
- the proof and replay still owed, with the issue that delivers each.

Every catalog operation is classified as modeled, not modeled (with a reason)
or deferred (with an issue); an authority or ordering operation cannot be left
unmodeled without one.

```sh
bun tools/formal/check-hub-models.ts --index   # index only, no Java
bun tools/formal/check-hub-models.ts           # index, then every model
bun tools/formal/check-hub-models.ts --rule access --rule decisions
bun tools/formal/check-hub-models.ts --base origin/main   # affected rules only
```

The full check needs Java 21 and fetches the pinned Quint and
[Apalache](../GLOSSARY.md#apalache). It starts one Apalache server for all
checks and runs several at once. It fails on a missing mapping, a model or
operation that moved or changed since the index recorded it, a timeout, a
deadlock, an inconclusive run, a fault the bound does not reach, a witness
that never completes, and a reported violation with no usable trace. A run
writes `.context/hub-models/run-record.json`: the revision, tool versions,
model digests, bounds, wall time, time to the first failure, the slowest
check, and each check's outcome, reproduction command and counterexample
trace (an Informal Trace Format file in `traces/`).

After changing a model or an operation's catalog section, review the index
entries, then run `bun tools/formal/check-hub-models.ts --write`. A changed
catalog section whose models stay as they are needs a recorded reason:
`--write --unchanged OP-HOST-04="why the model still holds"`.

The Quint check for [delegated merge](#checking-the-delegated-merge-protocol-in-quint)
stays separate.
