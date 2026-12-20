# Which facts can a change assessment use?

A later assessment needs to know what the producer actually saw.
For example, passing a check on a proposed change says nothing about
a different tree that ultimately landed. Keep the inputs below, under
their existing grants, even when no assessment is scheduled.

## Capture boundaries

The [cutover contract](../hub-protocol/README.md#common-schema-and-wire-rules)
uses version 1 of the existing operations. Store available evidence
before local pruning. Missing, incomplete and untrusted evidence must
remain distinguishable from a measured zero or a clean result.

| Fact and producer | Durable identity and clocks | Limits on interpretation |
| --- | --- | --- |
| Source deliveries and governed reads, `OP-SRC-01` through `04` | Persist delivery identity and extract each available source event, target, occurrence time, observation time and correction revision. Keep authorized per-area counts and classification revision locally when the landed comparison is available. | A notification can trigger refresh. It cannot certify history, acceptance or a complete diff. Keep feature gaps when a comparison is lost. |
| Private tracker, `OP-SRC-05` | [Delivery history](../hub-protocol/catalog-identity-and-sources.md#delivery-history) binds workflow transitions and required pull sets to the issue and event. Keep the original and revised commitments. | Resolve source state names under a versioned mapping. Ambiguous order, missing history or unavailable members preclude a definitive start or completion. Links in inventory alone never define the required set. |
| Private forge, `OP-SRC-06` | Preserve the merge event and actual before and after commits separately from the proposal base and head. Use the same event rules as the tracker. | Pull totals alone cannot assign edits to areas. A merge neither proves exposure to users nor confirms a defect. |
| Check source and inventory, `OP-SRC-07`, `08` | Retain observed check identity, attempt and revision with the affected commit and time where reported. Inventory supplies presence and coverage. | Unknown intervening transitions remain gaps. A check status cannot identify exercised assertions. |
| Claim, review read and acceptance duty, `OP-HOST-04`, `08`, `15` | Preserve forecast, routing, scope revision and times locally. Retain authorized review occurrences from source reads, including author, checked head, source revision, observation time, edits and dispositions where available. Pin each review page to its inventory. | A worker reply in `OP-WORK-04` records a proposal. A truncated page, missing summary, stale head or skipped review cannot establish convergence. An offer cannot prove launch or acceptance. Require a trusted verdict bound to the current scope. |
| Dispatcher result, `OP-HOST-07` | Keep run evidence with the authenticated attempt, lease generation and host. Preserve token lines, price basis, parent relationships, procedure, model, applied context and advisory signals where known. | A check receipt cannot establish why a test applies. A reported bill cannot establish billing authority. See the reconciliation below. |

The [fact matrix](fact-matrix.md) reconciles these boundaries with the
facts each assessment needs, one row per fact, and records the facts
with no field or column today as deferrals or unsupported measures.

Write typed, versioned details to [observation](inventory.sql) in the
producer's partition with the accepting decision. Encode the canonical
producer and target in `source` and the stable event key in `event_id`
using unambiguous tuples. Store the source observation time independently
of occurrence time. Leave `occurred_ms` null if only an observation
is known. Preserve authenticated receipt time on the decision. Use
[batch replay](../hub-protocol/ordering-and-recovery.md#source-batch-replay)
and ordinary durable invalidations to bring source contributions into
work. A refreshed projection must replace each superseded contribution
exactly once even after recovery.

Apply the intersection of current permissions for every referenced
input before emitting any drill-down, count or derivative. Do not copy
code, prompts, review text or credentials into analytics. Keep opaque
identifiers and restricted artifact references. Apply the
[measurement horizons](README.md#facts-to-keep-from-cutover), including
open-work carryover, purge propagation and withdrawal on unrecoverable
corrections. Keep the earlier scope and spent-to-date basis for open work
within those rules. An unavailable baseline stays unavailable.

## Pull request approvals

A reviewer can withdraw an approval while the branch stays still. Keep
the source's decision separately from the review history and from any
requirement that Jig evaluates for the current head.

- Record each accepted `approvalEvidence` snapshot in `event_record`
  with its source revision, observation time, comparison, coverage,
  decision and any reported decision time and requirements digest.
  Separate connector reports from trusted reads under the
  [source write rules](README.md#source-writes). An authenticated change can
  invalidate a cached result. An unconfirmed report can prompt a
  governed refresh but cannot override a verified decision.
- In the same repository transaction, write each distinct event revision
  to `observation`. Scope identity to the producer, forge, immutable
  repository and pull. Keep request and review IDs, the requested or
  reviewed commit (including unknown), action, occurrence time and
  distinct actor and reviewer identities and kinds where reported.
  Resolve managed identities only from independent local evidence.
  Preserve a dismissal or supersession alongside the original submission.
  Reapproval has its own review ID.
- Apply the outer revision check first. Within an event ID, a repeat
  adds nothing. Reject divergent repeats or changed identity. Keep
  time corrections at higher revisions. Fold each event once at its
  highest revision, irrespective of arrival order. Never delete on
  omission. A complete report missing a retained event or regressing
  its revision has disputed coverage. Keep the report and project
  unknown until a trusted read reconciles it. A bounded slice cannot
  prove completeness by itself. Preserve gaps through pruning and
  restore.
- Project confirmed facts onto [source_item](inventory.sql) for the
  exact head, base and base ref. Keep the source revision in
  `approval_rev` and the hub revision in `evidence_rev`. Historical
  coverage (`approval_coverage`) can be partial or unknown even when
  the forge confirms a current decision directly. Clear `approval_expires`
  for a disputed, unavailable, unbound or unverified decision. A
  connector report that opens a dispute leaves a confirmed decision
  as it is, until the next trusted read or its own expiry.
  Also clear it when a trusted read states no approval: what the read
  left out may no longer hold. Bound it by the earliest contributing
  expiry and ten minutes from observation. Recheck at emission, against
  the head, base, base ref and requirements digest the approval is used
  for. An omitted or expired result cannot establish that no approval is
  required.
- On changed events, decision, requests, requirements, comparison,
  policy, trust or coverage, advance evidence, clear affected cached
  judgments and issue the [source invalidation](README.md#decision-order)
  even at the same head. Retire affected snapshots and refresh Work
  and Merge together. Recheck visibility before every read. Derive
  `jigRequirement` and its reason under current policy. Establish
  human approval independently from verified, still effective reviews
  of this head. Compute `approvalWait` from current blockers. Only
  complete blocker evidence can establish that approval alone is due.
  Missing inputs leave the corresponding answer unknown. Never infer
  quorum from review counts or carry a witness to another commit.
  [Readiness](../../docs/adr/ADR-0029-merge-readiness-is-read-from-facts.md)
  can coexist with an outstanding approval. Recording evidence grants
  no permission to submit a review, change policy or merge.

The [SQLite example](check-approvals.ts) assumes independent confirmation
of the fixture facts. Replaying a prior approval after a
[dismissal](../hub-protocol/fixtures/accepted/approval-dismissed.json)
leaves the requirement in place. Omitting the dismissal in a later complete
report withholds the result. The [full history](../hub-protocol/fixtures/accepted/approval-lifecycle.json)
restores the reported decision even in reverse array order. An older
correction cannot replace a newer one.

## Folding work results

Use the [work result](../hub-protocol/catalog-host-and-worker.md#op-host-07--workresult-v-1)
replay key for the whole request. Separately deduplicate across proposal,
terminal, historical and independently authorized reports.

- A run is local to the authenticated instance, host, work and attempt.
  A check adds `runId`, `checkId` and check attempt to that identity.
  Keep the latest revision for that exact key. Distinct attempts survive.
  An equal revision with conflicting evidence marks that check disputed.
  Never transfer results to another base, head, tested tree, definition
  or policy. Reassess whenever an input changes.
- Keep provider reports as observations. Only fold confirmed charges in
  the work partition after independently verifying account ownership,
  work attribution and billing evidence. If that path is unavailable,
  show reported amounts separately and withhold confirmed spend. Deduplicate
  by provider, account and charge ID across hosts, parent and child runs.
  A report for another binding, work item or currency cannot reassign a
  charge. Quarantine discrepancies and withhold affected totals pending
  reconciliation. Never combine currencies implicitly.
- A matching revision and content is a duplicate. Conflicting amounts
  or times at the same revision suppress the contribution until a higher
  trusted revision settles it. Ignore stale corrections. Update both
  charge-date and merge-period totals. Never add an estimate to a bill,
  count inclusive parent totals alongside children or turn a missing
  report into zero. Keep unknown coverage for an incomplete run graph.
  This contract adds no billing fetch, paid call or new write authority.

## Replay example

Run `bun tools/design/verify-hub-storage.ts`. The
[delivery replay](check-delivery.ts) folds the
[worked delivery](../hosted-hub.md#worked-delivery) as an
[arrival stream](fixtures/worked-delivery.json) into a fresh database
built from these schemas. The stream reuses the accepted
[scope](../hub-protocol/fixtures/accepted/delivery-scope.json),
[merge](../hub-protocol/fixtures/accepted/delivery-merge.json),
[failed check](../hub-protocol/fixtures/accepted/delivery-check.json)
and [retry](../hub-protocol/fixtures/accepted/delivery-retry.json)
messages and adds the review of head A, the second merge, check
observations, a parent run's report, the acceptance verdict and the
final tracker state. Each message keeps its source occurrence and
observation times separate from the hub's receipt time. Each must pass
its version 1 request schema and the shared runtime rules before it is
folded. The hub's own ledger supplies the granted attempts and the
scope each acceptance offer carried. Charge attribution is assumed
verified, since no billing producer exists at cutover.

The replay establishes these results:

- Both scope revisions survive with their effective times and required
  pulls. Acceptance covers the revised scope only through the offer
  that carried it. A verdict on the original scope cannot.
- The review of A stays in the history. A late passing report for A
  cannot cover head B. A corrected check receipt replaces the one it
  supersedes once. Coverage is shown per required pull against that
  pull's current head: an approval posted on one pull for another
  pull's head covers neither.
- A redelivered report adds nothing. A second reporter of the same
  charge leaves one charge with both reports kept. A late correction
  after the merges replaces it once. A stale report is ignored.
- Two granted attempts at B confirm $3. A report without the granted
  lease is refused. So is a changed payload under a used key.
- The missing bill for A and the failed attempt's partial report each
  withhold the total and the cost per delivered unit. The confirmed
  subtotal stays visible. An unverified claim is shown apart.
- Two distinct merges land at minutes 60 and 80. The checks at each merge
  are the statuses observed by the time it landed; a check that fails
  after the merge leaves them unchanged. Commitment to acceptance
  takes 90 minutes. Without the first Todo transition, the duration is
  unknown even though the tracker reports Done. A missing merge,
  acceptance or check observation withholds the measures that need it.

Replaying the stream twice, reversed or in seeded shuffles yields the
same projection. Every clock comes from the messages and the ledger.
A [separate check](check-evidence.ts) covers charge conflicts: a report
for another binding, work item or currency withholds the subtotal until
a newer trusted revision settles it. It also refuses a second receipt
row under the same check key and confirms the merge commit differs from
the reviewed head.

The replay exercises storage keys and fixture semantics only. Adapter
tests must still establish trusted intake and billing attribution, real
source history coverage, access revocation and recovery after an
interrupted replay.

## Derived later

Keep the [Delivery Unit](../hub-delivery-units.md) function,
[verification obligations](../hub-verification-assessment.md),
[quality judgments](../hub-quality-assessment.md) and
[managed reviewer](../hub-managed-review.md) decisions outside these
messages. Derive proposed measures locally from permitted records.
Deployment exposure, attributed incidents, unavailable verification
details, missing bills and independent review verdicts without an
authorized producer stay unknown. A score grants no authority.
