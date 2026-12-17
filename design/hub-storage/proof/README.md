# Can recovery grant another launch?

A dispatcher may lose the answer to a launch request after the hub records
its decision. Recovery must rebuild the record without sending another
permission. A crash can therefore leave the work unstarted.

[Admission.lean](Admission.lean) checks this part of the
[verification matrix](../../hub-protocol/verification-matrix.md) for a
single launch reservation and its bound invocation. It starts after a
successful claim, reservation and local `consume-pending` journal write.
It connects [`OP-EFF-02`](../../hub-protocol/catalog-effects-and-extensions.md)
to the local handoff for [`OP-WORK-02`](../../hub-protocol/catalog-host-and-worker.md).
Publication requires its own reservation.

## Reproduce

From the repository root with the pinned [Lean toolchain](../../../formal/lean-toolchain)
installed, run

```sh
(cd formal && lean -DwarningAsError=true ../design/hub-storage/proof/Admission.lean)
```

On 2026-12-17, Lean 4.36.0 checked the examples and theorems. The
`#print axioms` reports for both theorems list only the standard
`propext`, `Classical.choice` and `Quot.sound`. The file imports only
`Init`. This is a standalone design experiment outside the release build.

## What the proof checks

- `consume` serializes the successful append to the independent log.
  A duplicate consumes nothing. `commit` applies the decision locally.
  `reply` can issue a receipt only on the original path after commit.
  A hub crash discards the local copy and the right to answer.
  `recover` replays the logged decision without restoring that right.
- The same packet can be presented repeatedly until lost. The host
  records `handoff-started` and advances its rollback guard in one
  durable step before `launch`. A host crash loses the continuation
  and ends the original invocation. The counters observe receipt issues
  and runtime calls. Neither counter controls a transition.
- `anyTrace` proves by induction that runtime calls never exceed issued
  receipts and that at most one receipt is issued, for arbitrary finite
  histories, including reordering, duplication, loss and repeated crashes.
  `noRegrant` proves that after recovering a logged decision no subsequent
  trace can issue another receipt, even if none was sent before recovery.
  Existing in-flight packets remain subject to the host checks.

The examples reach a successful launch, a crash between append and
commit, a lost reply and host crashes before and after the journal write.
As a negative control, `transition true` restores the right to answer.
The same lost-reply trace then issues two receipts. The correct transition
issues one and leaves no packet after loss.

## What remains to check

The model assumes atomic, fenced append and signing, a non-rollback
host journal, an authenticated invocation, an exclusive work decision
and one runtime call per continuation with retries disabled. The
[database trial](../trial/README.md) exercises some storage failures.
Actual adapters still need crash injection and replay of the same traces,
including the interval between a durable journal write and a runtime call.

This experiment does not establish progress, exactly-once execution,
external service behavior, or implementation conformance. It abstracts
away clocks, cancellation, grants, concurrent reservations, journal
proof validation and settlement. Those interactions still need the wider
[model checks, proofs and adapter tests](../../hub-verification.md#which-rules-to-prove).
