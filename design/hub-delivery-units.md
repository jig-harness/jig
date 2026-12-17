# Measuring delivery in the hosted hub

**What problem this solves.** A team merges more pull requests and
spends less per merge. Did delivery improve, did the team split work
into smaller changes, or did it spend the next week fixing mistakes?
A team should be able to trace a change in throughput back to the
work it accepted, the cost of getting there and what happened afterwards.

This study for [plan item 49](plan.md#49-the-hub-a-shared-control-plane-for-many-dispatchers)
proposes a [Delivery Unit](../GLOSSARY.md#delivery-unit) (DU), a
versioned estimate of the engineering work represented by a delivery.
The [hosted hub](hosted-hub.md#build-order) needs the underlying facts
from first use. Testing a scoring policy can proceed independently.
Publishing scores and building the analysis views come later.
The score has no role in scheduling, compensation, review or merge decisions.

## What to count

Keep these questions separate. A one-line fix can require days of
investigation, affect every installation and prevent a costly failure.

| Question | Evidence |
| --- | --- |
| What arrived? | The change that survived into accepted scope, including tests and supporting material |
| How difficult was it? | Original forecast, structural features and independent estimates of implementation difficulty |
| Was it safe? | Exposure, reversibility, verification and remaining uncertainty from [managed review](hub-managed-review.md) |
| Did it work? | Acceptance, confirmed defects and reversions over equal observation windows |
| Was it valuable? | A separately defined outcome, such as a reduction in failed requests after deployment, with baseline and observation window |

Do not convert DU into hours worked, time saved, profit or a measure of
individual productivity. An investigation with no code change can be
valuable. Show such work separately. The candidate below estimates only
work visible in a change. It may miss even most of the effort on some tasks.

### From changes to accepted scope

Keep the [original forecast and delivery clock](hub-data.md#measurement-and-comparison).
Use distinct populations for analysis.

- **Change.** Count a merged [pull request](../GLOSSARY.md) once by
  source instance, repository and stable pull identity. Measure the actual
  landed change against the integration tree immediately before it. Keep
  submitted revisions and gross activity separate from this final change.
- **Deliverable.** Use a tracker item with an explicit, versioned set of
  required changes and acceptance criteria. Record who changed the set,
  when and why. Delivery requires tracker confirmation and every required
  merge. For analysis by acceptance, also require the recorded verdict
  where the process requires one. Use the latest required event time.
- **[Epic](../GLOSSARY.md).** Retain the original commitment, additions,
  removals and independent acceptance of the resulting scope. Sum
  distinct accepted deliverables once under a fixed grouping. Never
  add the change and epic views to the deliverable total.

Pin how acceptance criteria map to deliverables at commitment. Track
item splits and joins against that grouping. If the same scope moves to
new items, recombine its surviving changes before scoring, credit it
only when the whole scope has been accepted and count its costs once.
For comparisons across periods use a common grouping or withhold the
comparison when scope cannot be matched. Report real scope changes
separately.

For a deliverable, reconstruct the combined change for each repository
using the ordered, attributed changes from the original baseline.
Check against the integrated result for the affected content. A plain
comparison of the first and last trees can include unrelated work.
Require unambiguous attribution where edits overlap. Combine features
across repositories before applying the score. A shared change counts
once overall. Allocate only independently measured parts to items.
With an indivisible shared change, show a combined delivery for the
linked items once all have arrived, or leave it unallocated. Never
divide equally based on link count. Withhold a score when the comparison
cannot be made reliably. Keep the underlying merges and costs visible.

Count rewrites, review corrections and retries in activity and cost.
A change removed before acceptance contributes no surviving lines.
A later revert leaves the historical acceptance intact. Link it to the
original, show lost scope and rework in the later period and do not award
fresh output for the reversal or restoration of the same scope. A genuine
planned removal can earn credit. Require evidence distinguishing these
cases. Show unresolved classifications separately.

## A candidate scoring policy

Raw line counts are cheap. They overvalue repetition and conceal changes
to interfaces. A model reading a diff may recognize a difficult small fix,
but adds cost, disclosure risk and variation across runs. Start with a
deterministic calculation. Compare a separately reported semantic estimate
only with permission to process the evidence. Keep its input revision,
model, instructions, cost and uncertainty with the result.

For a scale check on 2026-12-17, take the last 50 first-parent commits
ending at [`076750471`](https://github.com/jig-harness/jig/commit/076750471c3c73871e84c5cde623d6a28c6d6590),
including releases. Sum numeric additions and deletions from
`git diff --numstat` against each first parent. Match reported paths exactly
to the union of declared generated outputs in that commit's
[change-area catalog](../GLOSSARY.md#change-area-catalog).
Those paths accounted for 457 of 163,968 lines overall, but 73 of 244
in [one change](https://github.com/jig-harness/jig/commit/9efbf36113944a2d66637d402b4cffece686e164).
Undeclared generated files escape this test. The counts show how an
exclusion can change one score. They establish no relationship to effort.

For an experiment, use a trusted, declarative policy pinned before the
work starts. Validate finite, nonnegative weights and bounded adjustments.
Reject executable expressions and changes to a delivery's own scoring
rules from the change being scored. Retain the policy contents and digest,
catalog revision, classifier and comparison versions, input revisions,
coverage, per-factor contributions and rounding rule.

1. Classify each changed portion once. Use [code statistics](../plugin/skills/code-stats/README.md)
   for file kinds. Resolve overlaps in catalog paths by a declared order
   with a fallback area. Keep all matches for review. Areas reached only
   by dependency do not gain lines. Classify pure moves, formatting and
   declared generated or vendored content before applying weights.
2. Sum the weighted surviving change across disjoint area and kind pairs.
   For this trial, let implementation count in full, tests at half weight,
   documentation at a quarter and configuration at half. Give pure moves,
   formatting, generated and vendored material zero weight. Require an
   explicit rule for other kinds. Report unsupported languages, binaries
   or truncated comparisons as gaps where they prevent classification.
3. Apply diminishing returns once per accepted scope under the committed
   grouping, even if several tracker items delivered it. For this
   candidate, a verified change to a public contract adds 25 percent
   once. Test cross-package and persistent-schema changes separately
   before adding them. Charge no premium for time, models, tokens, failed
   checks, review rounds or the reviewer's risk assessment.

```text
L = sum(area weight × kind weight × (added lines + 0.5 × deleted lines))
M = 1.25 for a public contract change, otherwise 1
DU = 4 × log₂(1 + L / 40) × M
```

With implementation additions weighted 1, implementation deletions weighted
0.5 and test additions weighted 0.5, 100 implementation additions, 20
implementation deletions and 20 test additions yield 120 weighted lines. A public
contract change earns 4 × 2 × 1.25 = 10 DU. Splitting those lines evenly
between pull requests and applying the curve twice would inflate output.
Require the combined example to give 10 DU in either arrangement.

Splitting tracker items can have the same effect. Without the contract
adjustment, 120 weighted lines yield 8 DU. Scoring two halves as separate
items would yield 5.288 DU each, or 10.576 DU for the same work. Use
the committed grouping to recover 8 DU even across the split.

These numbers are hypotheses. Freeze arithmetic and cross-runtime test
vectors before comparing implementations. For the trial, use exact
fractional weights and round the final score per deliverable to the
nearest thousandth, ties to even. Sum integer thousandths. Preserve an
organization's policy and a common comparison policy as separate series.
Recalculate history only where retained features suffice, with the new
revision clearly labeled. Never splice different policies into a trend.

## Before generating validators

For the proposed [version 1 operations](hub-protocol/schemas/registry.json),
trace each irreplaceable fact from its authoritative producer into the
[storage design](hub-storage/README.md#facts-to-keep-from-cutover).
At the shared contracts checkpoint, record a local derivation, a reviewed
message change or an explicit limit on supported coverage for each gap.

| Input today in the design | Evidence to keep or reconcile |
| --- | --- |
| `OP-SRC-01` through `OP-SRC-04` source deliveries and reads | Extract authenticated event times, stable identities, correction order, merge result and landed range at intake where available. Use [governed reads](outbound-calls.md) for missing evidence. Record gaps when a source cannot supply history. |
| [Tracker and forge observations](hub-protocol/schemas/sources.schema.json) in `OP-SRC-05` and `OP-SRC-06` | `observedAtMs`, current state, optional closure, dependencies, revisions and optional pull totals cannot reconstruct first entry into Todo, changes in required scope, merge time or per-area edits. For private sources, propose bounded typed transition, link and merge evidence from the connector when only it can observe these facts. |
| `OP-SRC-07` check status and attempt, `OP-SRC-08` inventory | Capture check transitions and affected revision where observed. Reconciliation establishes presence. It cannot fill intervening waits, attest acceptance or confirm a defect. |
| `OP-HOST-04` work claim and `OP-HOST-15` acceptance duty offer | Capture the forecast, units, routing and scope at pickup. Record grant, actual launch, waits and verdict separately. Persist a trusted acceptance result linked to the scope revision. An offer alone proves no outcome. |
| [Work result](hub-protocol/schemas/host.schema.json) in `OP-HOST-07` and [usage](hub-protocol/schemas/common.schema.json) | Execution metadata and usage are optional. Token lines can carry a source event identifier and usage can carry an estimate. Bind parent and child run identities, billing class, provider charge key, inclusion in parent totals, price revision and coverage wherever known. Propose typed host evidence for facts lost at local pruning. Reconcile later bills by charge identity separately. |
| [Viewer](hub-protocol/schemas/viewer.schema.json) snapshots and changes in `OP-VIEW-02` and `OP-VIEW-03` | `linkedIssues` and `linkedPulls` show associations. Preserve authoritative required membership and its revisions separately. Derive scores, totals and clocks inside the hub, outside the live feed. |

At merge, retain the comparison identities and permitted normalized
counts by area, file kind and change type, including exclusion reasons
and structural evidence. Where the source may lose earlier revisions,
compute those features while the evidence is available. Preserve enough
evidence for cumulative comparison or mark it unavailable. Do not retain
a copy of private code to support hypothetical future scoring.

Use versioned details on [observations](hub-storage/inventory.sql) with
event and observation times, binding and coverage. If occurrence time
is unknown, distinguish a fact about the observation itself from the
missing source transition. Never invent a start time. Corrections
replace the earlier contribution by source event and revision. Reject
conflicting duplicates. Keep measurement separate from work authority.

No new fields are valid on the closed messages by virtue of this study.
For any producer change, settle version compatibility, permissions,
bounds, retention and replay behavior in the [protocol](hub-protocol/README.md)
before generating clients. Update the catalog, schemas, fixtures,
storage mapping and verification matrix together. Run
`bun tools/design/verify-hub-protocol.ts` and
`bun tools/design/verify-hub-storage.ts`.

## What a team could see

Keep operational health in its existing view. A later Delivery view
could open a selected period in Work, with the factors behind a score,
the timeline, each attributable charge and the evidence for the verdict.
Provide the same selections by keyboard and touch.

| View | Measurement |
| --- | --- |
| Overview and output | Accepted DU per period, accepted items, distinct merges and excluded or incomplete deliveries. Separate gross activity, surviving work and rework. |
| Flow | First confirmed transition into Todo through acceptance, pickup through delivery, opening through merge, review request through completion and finding through verified resolution. Report commit to deployment only with deployment evidence. |
| Cost | Spend by charge date and separately total attributed spend on a fixed set of completed items divided by their total DU. Also report cost per distinct merge and DU per 1,000 currency units on matching populations. |
| Quality and review | Confirmed findings by severity, false alarms, investigation, repair and repeat verification costs, reverts and escaped defects in equal windows. Attribute a second review only its distinct confirmed findings. |
| Autonomy | Human decisions and intervention counts per accepted item and share completed under a declared intervention limit. Show missing human evidence. |
| Experiments | Compare procedures, model choices and review policies on matched [workload mixes](../GLOSSARY.md#workload-mix), with raw distributions, sample sizes, gaps and uncertainty. |

For example, an epic enters Todo Monday at 09:00, starts Tuesday at
09:00, records tracker delivery Wednesday at 10:00, finishes its last
required merge at 12:00 and passes independent acceptance at 15:00.
In the same universal time zone, commitment took 54 hours and execution
through delivery took 27. Trace the dependencies that determined finish
time. Show simultaneous work as occupied hours separately. Record
reopening without resetting the original clock. Show pending age and
cancellations alongside completion times.

Suppose 10 accepted DU cost 12 dollars in metered implementation,
five in review and three in investigation and repair. Report two
dollars per DU in metered costs, including 50 cents for review.
Show subscription usage separately. A separately labeled allocation
of another ten dollars in subscription and infrastructure costs
would put the allocated total at three dollars per DU. Keep estimates,
reservations, unmatched bills and abandoned work visible. Suppress
ratios for incomplete attribution or zero denominators. Count a real
paid retry once, even when it failed. Never count the same charge
again from a child run, a repeated report or the acceptance view.

Apply [access and retention rules](hub-data.md#storage-and-retention)
before joining or aggregating. Preserve the charge and merge periods
when selecting accepted work. The proposed 28-day limit on individual
numeric measurements constrains rescoring. Preserve only permitted
summaries and open-work contributions across expiry. Daily totals cannot
reconstruct overlapping edits or recover a missing first transition.
Cancel stale exports and withdraw affected results after correction,
deletion or lost access when they cannot be reconstructed. Do not
reveal hidden contributions through subtotals or coverage counts.

## Calibrating the score

Follow the [study discipline](review-finding-cost-study.md#how-it-works).
Freeze sampling, policies, controls, minimum coverage, agreement and
improvement thresholds before grading. Sample comparable work across
repositories, periods and change types, including deletions, small
critical repairs, tests, documentation and large mechanical changes.
Keep related changes together. Test the same accepted scope with
different pull requests, split tracker items and joined items. Require
the same score when regrouping is possible and a withheld comparison
when it is ambiguous. Reserve unseen repositories and a later time
window for the final test.

Independent engineers compare pairs for relative implementation
difficulty, with ties and insufficient evidence allowed. Hide the
author, scores, observed time, cost and each other's judgments. Report
agreement between graders first. Compare how often each candidate
orders a pair as the graders did. Include merge count, raw lines,
weighted lines, the structural model and any permitted semantic
estimate. Count ties consistently. Report uncertainty by repository
and work type. Include cost and repeatability of scoring.
Withhold the score if agreement or coverage is inadequate or the
candidate fails to improve meaningfully over a simpler baseline.

## Build order

1. Reconcile capture gaps at the shared contracts checkpoint. Test
   missing history, changed links and late corrections in fixtures.
2. Capture authorized facts on a fresh instance from first use. Replay
   duplicated and reordered reports, recover after interruption and test
   pruning, revoked access, shared costs and partial comparisons.
3. Run the study offline. Test equivalent splits, merged changes, moves,
   reversions, regeneration and repeated fixes. Compare in parallel with
   existing measures before exposing any score.
4. After cutover, trial the views with drill-downs to permitted evidence.
   Verify that totals reconcile and that a narrowed grant cannot reveal
   an earlier result.

## Left out

No historical import is required. This study makes no productivity
ranking, causal claim about model choice, automatic change to review
policy or promise of a financial return.

## Review

On 2026-12-17 an independent Codex reviewer examined the accounting
rules, examples and build order at
`4ebdf48131834c827f4150c642d3ab20b81b4b9c`.
