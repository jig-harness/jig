# Assessing the quality of a change

A repair removes a race from an old scheduler but leaves several ways
to update the same record. An engineer wants to know what improved,
what remains difficult to change and whether the race recurs in use.
A passing build alone answers none of those questions.

This study for [plan item 49](plan.md#49-the-hub-a-shared-control-plane-for-many-dispatchers)
proposes an independent assessment of the engineering solution at a
specific revision. Preserve it as a judgment made with the evidence
available then. Measure what happened afterwards separately. A team
can then check whether the judgments were useful.

## How it works

The [defect reviewer](hub-managed-review.md) looks for wrong behavior.
The [verification reviewer](hub-verification-assessment.md) asks what
could go wrong without a check noticing. The quality reviewer asks how
well the solution fits its purpose and what tradeoffs it introduces.
They can work in parallel on a common, authorized snapshot.

For example, the verifier finds no test of cancellation during a retry.
That gap stays in verification. If the code also loses the cancellation
when a retry takes ownership, record the failing sequence as a
[finding](../GLOSSARY.md#finding) and cite it in the reliability judgment.
If the reviewer cannot tell what survives, record uncertainty. Do not
deduct points for the missing test or count the same fault again for
each reviewer who saw it.

### Freeze the question

1. Read the applicable rubric, scope, expectations and review budget
   from protected policy. Freeze the instance, source binding, repository,
   change, base, candidate revision, acceptance criteria revision and
   policy digest. Include the relevant callers, contracts and permitted
   evidence available at that time. A change cannot select its own
   weights, exclude a dimension or relax a requirement.
2. Give the assessor fresh, read-only context under the
   [review execution rules](hub-managed-review.md#what-the-change-requires).
   Treat all submitted material as untrusted. Hide author, implementation
   model, spend, previous grades and other reviewers' conclusions where
   possible. Record what could not be hidden. Do not expose credentials or
   grant publication, correction or merge authority.
3. Assess how the base and candidate handle the same scenarios. Identify
   each changed responsibility, cite the most relevant evidence on both
   revisions and explain the practical consequence. Compare only the
   affected behavior. Mark new responsibilities without a comparable
   baseline. A missing baseline precludes a claim of improvement.
4. Save the original judgments before reconciling duplicate findings
   or revealing later outcomes. Record the rubric contents and revision,
   assessor, procedure, instruction revision, model and tool versions, input
   references, assumptions, uncertainties, duration and attempt cost.
   Later corrections or appeals create linked revisions. A new base,
   head, scope or policy requires a fresh applicability check.

Apply the same [budget and attribution rules](hub-managed-review.md#scheduling-and-paying-for-review)
as for other review work. Reuse trusted check evidence for identical
inputs. Reserve separate paid sessions for selected changes and a
random sample of the rest. Report eligibility, sampling probability,
attempts and skips so an expensive change selected for extra review
cannot silently stand for the whole population.

### Rate the solution

For each applicable dimension, ask a concrete question and cite a
changed path, decision, example or measurement. Include relevant contrary
evidence. The weights below are a candidate for an offline experiment.

| Dimension | Weight | What would distinguish a strong solution? |
| --- | ---: | --- |
| Correctness | 25 | The intended result follows even at a boundary or with invalid input. |
| Architecture | 15 | Responsibility stays with the component that owns the decision. Existing consumers can still use the contract. |
| Maintainability | 15 | A likely next change has a clear place to make it and a reader can trace its consequences. |
| Simplicity | 10 | Each new branch or abstraction earns its cost against a simpler alternative that meets the same requirements. |
| Reliability | 10 | Interruption, repetition and recovery preserve the promised result. |
| Security | 10 | Each actor can read and change only what its current authority permits. |
| Performance | 5 | Time, memory and external requests stay within a stated bound under representative demand. |
| Operability | 5 | An operator can detect a failure, locate its cause and recover safely. |
| Documentation | 5 | A caller or operator can follow the changed contract, including limits and failure cases. |

Use shared anchors and worked examples for each work type. A rating
of **1** means a demonstrated breach of a core requirement. **2** means
a material weakness with a concrete consequence. **3** meets the
agreed standard. **4** gives a demonstrated advantage in an important
scenario. **5** requires an independently reproducible advantage across
demanding cases, with tradeoffs accounted for. Extra code, longer
explanations and more tests confer no credit by themselves.

Show the current condition alongside the direction of change. For
example, replacing three inconsistent retry loops with one bounded
policy could move maintainability from 2 to 4. If recovery still loses
an outstanding write, reliability may remain at 1. Distinguish an
inherited fault from a new regression. Record the question, evidence
and severity even if the fault is outside the repair's scope.

### When a number would help

Start with the individual judgments. A later experiment could ask
whether a summary helps a team choose changes for closer inspection.

- Only trusted policy may mark a dimension inapplicable, with a reason.
  Remove its weight from both sums. Missing, disputed or inaccessible
  evidence for an applicable dimension means **unknown**. Withhold the
  summary on any unknown, incomplete run or empty set. Report what
  remains assessable to authorized readers.
- An unresolved serious finding keeps its severity visible regardless
  of other ratings. Withhold the number for any rating of 1 or 2 or
  an open finding at or above the policy's serious threshold. Preserve
  existing review and [quality gates](../GLOSSARY.md#quality-gate).
  A judgment can suggest further investigation. It cannot waive a
  check or declare a change safe.
- Require positive, bounded integer weights for applicable dimensions.
  Compute `20 × sum(weight × rating) / sum(weight)`, rounding once to
  the nearest whole point with ties to even. Publish the weights,
  contributions and omitted dimensions with the result. The scale ranges
  from 20 to 100 before withholding. It expresses an ordering under
  this convention, with no claim of equal real-world distances.

With all dimensions applicable, a 4 throughout except a 3 in correctness
gives `20 × (75 + 300) / 100 = 75`. If performance was guessed because
no representative workload was available, withdraw the number. If an
unauthorized read is then confirmed, surface that finding even while
performance remains unknown. Adding polished documentation cannot hide it.

Compare only like rubrics, applicable sets and work types. Publish
distributions, withheld counts and reasons together so omitting the
hardest changes cannot raise an apparent team result. Keep the final
pre-merge assessment for the landed inputs separate from earlier
attempts. Do not choose the best attempt, add scores across split
requests or multiply [Delivery Units](hub-delivery-units.md) by a rating.

## What happened in use

Follow the [outcome study](outcome-check-study.md) by specifying the
expected result, owner, exposure, observation sources and window before
looking at results. Bind the landed revision to the deployed artifact
and affected scope where the source allows it. Keep acceptance, merge
and first actual exposure as distinct events.

For a service change, a trial might track confirmed regressions during
the first seven days after traffic reaches the changed path. Require a
known denominator of eligible requests and continuous observation.
Report delayed rollout, partial exposure, periods without monitoring
and windows still open separately. A change with no traffic has no
observed failure rate. For an internal tool use eligible invocations.
A repository-only study may measure reversions after merge, clearly
labeled as such. It cannot infer production reliability.

Record confirmed escaped defects by severity, corrective work, cost,
reversions and linked incidents. Require independent attribution to a
specific change and cause. A revert for a change in direction is a
separate outcome. Group repeated reports of one cause. Count a shared
incident once overall and leave unresolved shares unallocated, following
the [finding cost study](review-finding-cost-study.md#tracing-findings-without-double-counting).
Measure effort on a later modification only with comparable tasks and
direct evidence of the original design's contribution.

Suppose two changes each receive 75. One has 20,000 eligible requests
over a complete week. Three reports identify one confirmed regression.
The other has two observed days and no reports. Show one distinct
defect for the first and an unfinished window for the second. Neither
report counts nor distinct defects measure the fraction of failed
requests. Do not retroactively edit either prediction.

## Before generating validators

Use the [capture boundaries](hub-storage/evidence.md#capture-boundaries)
and [measurement rules](hub-data.md#measurement-and-comparison).
At [cutover](hosted-hub.md#evidence-before-generating-validators) keep
authorized facts that cannot be reconstructed, within existing limits.

| Source | Preserve from first use where available | Limits |
| --- | --- | --- |
| Source reads and private observations (`OP-SRC-05`, `OP-SRC-06`) | Scope revisions, links, base, head, landed range and event times with source identities, revisions and observation times | A current link cannot establish original scope. Merge alone cannot establish exposure. |
| Review and check records | Revision, reviewer, status, finding reference, severity, disposition, correction and revert links where the source supplies them | Preserve missing or truncated history. Thread resolution cannot establish truth. |
| Host results (`OP-HOST-07`) | Execution identity, procedure, model, verification receipts, charge identities and coverage, including parent and child relationships | Deduplicate replay. Count real retries once each. Keep downstream investigation and repair separate from assessment spend. |

Store assessments and independent grading locally when the experiment
runs. Never interpret a learning signal as a grade or permission.
Treat deployment, exposure and incident data as unknown until an
authorized source exists. A future remote assessor or outcome provider
needs its own bounded contract, grants, revision and replay tests before
its results can be trusted. No score field is required at cutover.

Apply [storage and retention](hub-data.md#storage-and-retention) before
joining, displaying or exporting evidence. Use restricted references
rather than copies of private source or prompts. Suppress totals and
missing counts that could reveal hidden work.
Remove access on grant loss. Recompute or withdraw derived results after
correction or deletion, including cached summaries. Individual numeric evidence expires after
28 days under the proposal. A seven-day window can still lose its inputs
after a delayed deployment. Freeze permitted summaries before expiry
or mark a gap. Do not reconstruct per-change results from daily totals
or promise longer follow-up without an approved retention design.

## Calibrating the judgments

Follow [the procedure study](procedures.md#measuring-the-judge).
Freeze the case list, thresholds, costs, decision owner and comparison
method before grading. Separate seeded faults and clean controls from
ordinary work. Apply the same scope in both review groups. Count only
weaknesses introduced or worsened by the change, or existing faults
on which the changed behavior now depends. Require evidence of that
connection. Record unrelated inherited faults separately, outside
the comparison of additional findings.

Keep related changes together. Reserve unseen repositories
and a later time period. Test equivalent refactorings, superficial
rewrites, hidden author changes, misleading descriptions and attempts to
modify the rubric. A planted serious defect must never earn a number.

Independent engineers grade identical snapshots blind to the automated
ratings and later outcomes. Keep disagreements, then adjudicate them
separately. Repeat a fixed sample with fresh sessions. Measure agreement
per dimension, serious misses, false alarms, unknowns, added investigation
time and full cost. Evaluate any summary separately against the
dimension report alone. Compare equally exposed changes with a matching
[workload mix](../GLOSSARY.md#workload-mix), risk and observation time.

For example, a pilot could require at least 100 ordinary cases, 90%
usable paired judgments per dimension and 80% exact repeat agreement
among those pairs. Require human agreement at that same threshold
before evaluating the automated assessor against the same standard.
Predeclare limits for false alarms, missed serious defects, cost and
added delay. Withhold conclusions where a sample or evidence falls short.
Stop on failed controls or breached limits. Expand only if independent
grading confirms more distinct, material weaknesses per eligible change
than existing review alone at the same budget. Require the lower end
of a predeclared confidence interval for that difference to exceed zero.
For a fixed number of follow-up reviews, test whether showing the
summary alongside the rubric identifies more independently confirmed
problems than the rubric alone. Withhold the number without a clear
gain on held-out work. Report sample sizes and uncertainty.
Recalibrate on changes to the model, procedure, instructions or rubric.

## Build order

1. Exercise source capture, correction, missing evidence and deletion
   against the shared contracts. Leave assessment optional.
2. Build the offline rubric and controls. Compare the independent
   assessments with existing review on frozen cases.
3. Trial advisory reports on opted-in repositories. Compare the
   judgments with later outcomes before exposing any summary.

## Left out

No individual ranking, compensation, routing, automatic correction,
release or merge decision follows from a rating. Business impact needs
its own evidence. The study makes no change to the live review policy.

## Review

On 2026-12-17 an independent Codex reviewer examined the quality rubric,
comparison criteria and build order
at `9337925f22aa518464f9b5f5d5ace7007e52cdcf`.
