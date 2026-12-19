# Formal Verification Models

Machine-checked [Lean 4](https://lean-lang.org/) specifications for Jig's
highest-stakes state machines and safety boundaries. The drive-pr lease model
carries executable conformance vectors replayed against the TypeScript
implementation; the delegated-merge models (Lean and Quint) are models only,
because the harness that replayed the dispatcher's merge code against them is
deleted on the `hub-1.0` branch, where that code leaves the tree (`main` holds
the code and the harness as released); the
park-settlement models are design-level proofs of
[design/plan.md §42](../design/plan.md#42-the-dispatch-dashboard-one-place-to-watch-and-steer-the-line)
with no runtime replay of their own. Working rules for sessions editing this
tree live in [AGENTS.md](AGENTS.md).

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
| [DelegatedMerge/Policy.lean](JigFormal/DelegatedMerge/Policy.lean) | [ADR-0030](../docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md), [merge-policy.ts](../plugin/dispatch/lib/merge-policy.ts), [merge-policy-checks.ts](../plugin/dispatch/lib/merge-policy-checks.ts) | Admission requires unpaused host, certified pinned head, same-repo default branch, zero unresolved threads, no hold or HITL labels, readable tracker/files, no protected or workflow paths, trusted required checks, reviewer check pass, and fail-closed ambiguous app-check ordering |
| [DelegatedMerge/Journal.lean](JigFormal/DelegatedMerge/Journal.lean) | [merge-journal.ts](../plugin/dispatch/lib/merge-journal.ts), [merge-pause.ts](../plugin/dispatch/lib/merge-pause.ts), [tick-merge.ts](../plugin/dispatch/lib/tick-merge.ts) | No second arm while pending; sent or crashed targets are permanently fenced across restarts and operator stop-file removal; failed `merge.pause` writes keep the host blocked; attempts stay bounded at 3 in total (the first attempt plus two retries); `refused` and `mismatch` never coexist under the act lock; interlock releases only after an acknowledged stop |
| [DrivePr/LeaseFencing.lean](JigFormal/DrivePr/LeaseFencing.lean) | [liveness.ts](../plugin/shared/liveness.ts), [lease-records.ts](../plugin/skills/drive-pr/scripts/lib/state/lease-records.ts), [lease-tree.ts](../plugin/skills/drive-pr/scripts/lib/state/lease-tree.ts), [lease-admission.ts](../plugin/skills/drive-pr/scripts/lib/state/lease-admission.ts), [lease-fence.ts](../plugin/skills/drive-pr/scripts/lib/state/lease-fence.ts), [stop-ownership.ts](../plugin/skills/drive-pr/scripts/lib/state/stop-ownership.ts) | Stored generation and revision values stay below the model's next counters (a bound, not strict monotonicity; production tree revisions are random equality tokens); superseded and regressed generations fail `sameAdmission`; dead verdicts are always stale while unexpired foreign/unreadable verdicts fail closed; live foreign trees block claims (atomic in the model only: production claims the tree first and compensates on refusal); `rollbackTreeLease` never clobbers a later sibling's revision; the named-PR `refuseLiveRivals` subset of `assertRemoteMutationAllowed` refuses any live rival (the all-PR scan, database-instance check and lock hold are not modeled) without trusting `isRecycledPid`; `isRecycledPid` requires strictly earlier valid ISO timestamps; operator stops, with the ledger enabled, require actor-matching published ownership (clone and takeover checks are assumed, and `DRIVE_PR_LEDGER=off` stops are outside the proof); claim transitions model write-producing claims by identified callers, with the no-write fast path and sessionless deferral outside the model, and `isRecycledPid` assumes its timestamps are parsed valid tokens |
| [ParkSettlement/ExpiryFence.lean](JigFormal/ParkSettlement/ExpiryFence.lean) | [design/plan.md §42](../design/plan.md#42-the-dispatch-dashboard-one-place-to-watch-and-steer-the-line) | Pending expiry activates only after the compatibility fence is on and in-flight legacy writers drain; at most one terminal outcome per occurrence; immutable atomic fence winner; occurrence-bound answer isolation; crash recovery preserves authoritative shared state |
| [ParkSettlement/GrantRevocation.lean](JigFormal/ParkSettlement/GrantRevocation.lean) | [design/plan.md §42](../design/plan.md#42-the-dispatch-dashboard-one-place-to-watch-and-steer-the-line) | Stale revision confirmations, superseded handshake generations, and retired authority instances are always rejected; expired laptop grants hide all rows (including offline); expired hub grants hide all hub-backed rows; every visible row satisfies live dual-authority scope and expiry |
| [ParkSettlement/AuthorityEpoch.lean](JigFormal/ParkSettlement/AuthorityEpoch.lean) | [design/plan.md §42](../design/plan.md#42-the-dispatch-dashboard-one-place-to-watch-and-steer-the-line), [design/dispatch-dashboard.md](../design/dispatch-dashboard.md#the-source-feed-from-a-host-to-a-dashboard) | An attestation recording an older epoch than the current one (`att.epoch ≤ s.currentEpoch`) is rejected after a handoff, and the replay check binds its host to that epoch's authority record; delayed replay of accepted settlements survives arbitrary later handoffs; accepted settlements are unique and never replaced; incomplete reads, scope invalidations, `history-pending`, and `history-exhausted` never settle an occurrence |

## Protocol preconditions surfaced by the proofs

Formalizing these models surfaced concrete constraints that prose alone hid:

- **Single-writer act lock & mismatch fencing (`DelegatedMerge/Journal.lean`)**:
  safety of `recordMergeRefusal` requires the act lock so a stale process
  cannot race with `recoverMergeVerification`. Defense-in-depth in
  [merge-journal.ts](../plugin/dispatch/lib/merge-journal.ts) also explicitly
  fences `"mismatch"` alongside `"closed"`, `"merged"`, `"audited"`, and
  `"exhausted"` in `previouslyAttempted`.
- **Monotonic hub clock & rejecting future-dated observations (`ParkSettlement/AuthorityEpoch.lean`)**:
  for delayed replay to remain valid after a handoff closes an epoch's
  `endTime` and `maxCoverageRev`, the hub must reject reports whose `obsTime`
  exceeds the hub's clock (or whose `coverageRev` exceeds the current coverage
  revision) at acceptance time, and must never move its epoch-closing clock
  backward across a handoff.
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
verify that [vectors/delegated-merge.json](vectors/delegated-merge.json) and
[vectors/drive-pr-lease.json](vectors/drive-pr-lease.json) are fresh:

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
bun tools/formal/check-hub-models.ts --base origin/hub-1.0   # affected rules only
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
