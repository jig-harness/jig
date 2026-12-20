---
title: "ADR-0029: Merge readiness is one label read from the facts on a pull request's head, whatever route finished it"
type: adr
status: approved
description: "The dispatcher's tick grants jig:ready, the one merge signal, exactly where the Ready predicate places a pull request in Ready to merge, by the drive route or the facts route; jig:converged keeps meaning only that the drive converged; a hold never withholds readiness; the label is withdrawn only on its own facts; with no answer nothing is granted; delegated merge never arms on it"
lifecycle: permanent
version: "1.0"
last_updated: 2026-12-02
owner: maintainers
decision_date: 2026-12-01
supersedes: ~
superseded_by: ~
related:
  - docs/adr/ADR-0003-a-person-merges.md
  - docs/adr/ADR-0021-outbound-calls-are-governed.md
  - docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md
  - docs/adr/ADR-0022-a-chat-bridge-turns-a-click-into-one-request.md
tags: [adr, dispatcher, labels, merge, board]
---

# ADR-0029: Merge readiness is one label read from the facts on a pull request's head, whatever route finished it

**Status:** Approved · **Date:** 2026-12-01 · **Deciders:** Jig's maintainers

## Context

Where a repository turns the [pull request state labels](../../GLOSSARY.md)
on, `jig:converged` was the only label that told a person "merge this", and
the [dispatcher](../../GLOSSARY.md)'s tick projected it only from a drive
ledger that stopped converged at the head it verified. A pull request
finished by another route never got it: a drive parked, a person or an
agent settled the parked work by hand, and the pull request ended with no
conflict, its checks green and no thread open, yet still carried `parked`,
`stale` or even `driving`, and `hold` where a person had stood the
dispatcher down. A person who merges from the labels could not trust them,
and one who merges from a chat recommendation had nothing to check it
against.

The forces:

- The [labels chapter](../../plugin/protocol/pr-labels.md) is stable: a
  value is never removed or given another meaning
  ([protocol](../../plugin/protocol/README.md)). Repositories filter on
  `jig:converged` as "the drive converged".
- A hand-finished head never met what `CONVERGED` requires (the reviewer
  reviewed that head, no summary finding left), so it must not be called
  converged.
- The [board](../../design/dispatch-board.md#ready-exactly), the
  merge-ready announcement and `jig ask` already share one Ready predicate.
  A second rule for the label would let them disagree.
- A label write can start a CI run where workflows run on label events, so
  a label that follows every move of the base costs a run per pull request
  per merge.
- Outbound calls are governed
  ([ADR-0021](ADR-0021-outbound-calls-are-governed.md)): reuse before
  sending, and say what the reader does with no answer.

## Decision

1. **One merge signal, added beside the states.** The tick writes a label
   of its own, `ready` under the repository's prefix (`jig:ready`), of a
   kind of its own in the labels chapter (`readiness`). It sits beside the
   state label. `jig:converged` is unchanged: still projected from a
   converged ledger, still meaning only that the drive converged. The
   documentation and the dashboard point to `jig:ready` for merging. Green
   is its colour alone.
2. **The label is the Ready predicate.** The tick grants `jig:ready`
   exactly where the predicate places the pull request in Ready to merge
   (any lane), and the board, the announcement, `jig ask` and the label
   read that one predicate. A pull request reaches Ready to merge by the
   **drive route** (its drive converged at the head it verified) or the
   **facts route**: no drive verified the head, no drive runs on it or is
   launched on it this tick, and no park, line need or steward need waits
   on a person. An action a hold label stands down launches nothing and
   notifies nobody, so it withholds nothing. A park on a review thread
   counts as settled once its thread is resolved, and the notification the
   plan sends of a parked drive withholds nothing beyond its parks; any
   other park waits for a person's answer. On either
   route the head must have no conflict, every required check green
   (required as the base branch's protection and rulesets say, or as
   `ci.required_checks` lists), no unresolved thread, not be a draft, and
   carry no CI hold label. Where the repository names a reviewer app, its
   check on the head must be neither missing nor failed: the facts route
   has no drive verification behind it, so this is its review witness.
   Where it names none, no person's approval is required beyond what the
   forge requires.
3. **A hold is only "don't drive".** A person's `hold` label never keeps a
   pull request out of Ready to merge; the card shows it as a fact. On a
   held pull request the tick adds no state that promises the dispatcher
   will act (`stale`, or `driving` with no live drive), and still writes
   readiness. A ledger the dispatcher re-arms projects `stale`, never
   `driving`.
4. **Granting clears what the facts contradict.** Granting `jig:ready`
   removes `parked`, `stale` and `driving` whatever the ledger says.
   `held` stays.
5. **Withdrawn only on its own facts.** The tick withdraws the label at the
   first tick at which a fact stops holding: a push, a conflict, a failed
   required check, a new unresolved thread, a new park, a return to draft,
   a drive that starts. After a push, only a read of the new head that
   places it in Ready to merge again keeps it: a new head whose checks
   still run, or whose mergeability the forge still computes, has not
   earned it. A pull request that only falls behind its base (the one in
   update next, and those in Coming behind it), or waits on an approval the
   forge requires, keeps it.
6. **No answer grants nothing.** When the board read is skipped for the
   forge's budget or fails, the tick grants nothing, withdraws only on what
   its listing of pull requests shows (a moved head, a conflict, a draft,
   an unresolved thread), and otherwise leaves the label, reporting it as
   not read with the age of the last reading. A candidate's reading is
   reused under its head and the state of its checks.
7. **Readiness starts nothing.** The label changes nothing the tick
   launches. The merge command a facts-route card gives is pinned to the
   head the facts were read at. A delegated merge stays bound to the head
   a drive certified and never arms on `jig:ready`; the follow-up stays
   triggered by the merge.

## Alternatives considered

- **Replace `jig:converged` with `jig:ready`, keeping `converged` as a
  tombstone.** A new chapter version and a **Breaking** change for every
  repository that filters on `converged`, for no gain the additive label
  does not give. Rejected.
- **Give `jig:converged` the new meaning.** A hand-finished head never met
  what `CONVERGED` requires, so the name would claim a verification that
  never happened. Rejected.
- **Certify a hand-finished pull request into a converged ledger.** The
  ledger would claim a review that never happened. Superseded by this
  decision.
- **Make "protection lets it merge" a condition of the label.** The forge
  reports `BEHIND` on every ready pull request after each merge into the
  base, and `BLOCKED` while a required approval is missing: the label
  would be withdrawn without a conflict, at a label write and a CI run per
  pull request per merge. The board's lanes (approve first, update next)
  already say which forge act is left.
- **Require a person's approval on the facts route.** Where agents push
  under a person's own account, that person cannot approve their own pull
  request, so readiness would never show on exactly the pull requests it
  is for. The reviewer app's check is the witness where one is named, and
  the forge's own approval rule, read as the approve first lane, stands
  where none is.

## Consequences

- A person who merges from labels merges `jig:ready`; a pull request a
  drive finished carries `converged` and `ready`, one finished by hand
  carries `ready` alone.
- The board read widens from converged drives to readiness candidates,
  pre-filtered from the listing the tick already holds (managed, not a
  draft, not conflicting, every thread resolved on a complete page,
  nothing of its drive waiting, and no drive the dispatcher re-drives or
  re-arms by itself unless a person holds it), so it reads only pull
  requests that could be ready.
- A team that copied the optional state-labels workflow copies it again,
  so `jig:ready` leaves on a push before the next tick.
- The chat bridge, the hub and delegated merge read readiness from this
  rule; none of them widens it. Delegated merge keeps its own trigger, the
  certified head.
- A merge without the label stays a person's act
  ([ADR-0003](ADR-0003-a-person-merges.md)): readiness is a signal, not a
  merge.

## Implementation

The predicate is `packages/harness/src/skills/drive-pr/lib/merge-ready.ts`
(`routeOf`, the facts route's `settled` fact), the verdict beside the
ledger is `plugin/dispatch/lib/readiness.ts`, the board read's candidates
and kept cards are `plugin/dispatch/lib/board.ts`, and the label and its
effect on the states are `plugin/shared/pr-labels/projection.ts`
(`READINESS_LABELS`, `factState`).

## Extraction (decisions-become-checks)

- `plugin/shared/__tests__/pr-label-colors.test.ts` keeps green for the
  readiness label alone.
- `plugin/dispatch/__tests__/readiness.test.ts` holds the grant, the
  withdrawals, the no-answer rule and the agreement of the label, the board
  card and the line `jig ask` reads.
- `bun tools/protocol/generate.ts --check` holds the labels chapter to the
  code, `readiness` kind included.
