# How well is a change verified?

**What problem this solves.** A pull request adds a test for a new rule.
The test passes even if the implementer removes that rule, because
another safeguard catches the same example. A reviewer needs to know
which wrong result could still ship and how to expose it.

This study for [plan item 49](plan.md#49-the-hub-a-shared-control-plane-for-many-dispatchers)
proposes an independent assessment of a particular change. It builds on
the [checks a change must supply](hub-verification.md#what-a-change-must-show)
and the planned [test gap review](review-lenses.md#the-seed-lenses).
The specialist gives advice. Repository policy still decides which
checks must pass. [Test coverage](../modules/M14-testing-strategy/README.md)
across the suite remains a scheduled trend.

## How it works

### Establish the claims before looking at results

A [verification obligation](../GLOSSARY.md#verification-obligation)
pairs a claim about a change with the evidence needed to establish it.
For example, after a grant is revoked and issued again, an old work
order must still be refused. A test that refuses a caller with no grant
does little to establish that distinction.

1. Read the acceptance criteria and applicable rules from trusted
   revisions. Compare the base and candidate, including deletions,
   dependencies, generated readers and indirect callers. Use the
   [change areas](../.config/change-areas.yaml) to find owners and
   candidate checks. Trace changed behavior across their boundaries.
2. Describe each obligation with its stable rule identity and version,
   affected operation and input conditions, expected observable result,
   plausible wrong result, required evidence and responsible owner.
   Include effects that must **not** happen, such as a second payment.
   Consider normal use, rejection, boundaries, concurrency, restart and
   loss of authority where relevant. Include changes to checks themselves.
3. Pin the applicable set, importance weights and mandatory status
   before grading. Preserve the reason for each exclusion. Only trusted
   policy can make a rule inapplicable. Record exemptions separately
   with their authority, scope and expiry. An exemption supplies no
   evidence that the underlying behavior works.
4. Let the independent reviewer propose missing claims. Record disputed
   scope explicitly. A newly accepted claim creates a new revision of
   the set and requires reassessment. Keep the prior result available
   under its original revision while retention permits.

Count a claim once even when several areas or tests reach it. Define
the unit of comparison by behavior and failure mode. Splitting one test
into many cases or renaming a check must leave the denominator unchanged.
Where a claim needs several independent forms of evidence, require all
of them for full credit.

### Ask what each check establishes

| Evidence | What to inspect | How a misleading pass can arise |
| --- | --- | --- |
| Static analysis and types | Exact rule, files examined, exclusions, suppressions and type boundaries | A rule runs only on the wrong directory or accepts an unchecked value |
| [Ratchet](../CONTRIBUTING.md#the-ratchet) | Base revision, candidate counts, rule configuration and approved exceptions | Removing one existing violation masks a new one in a count that stays flat |
| Focused tests | Inputs, changed path, asserted outputs and side effects, actual execution and observed failure for a new test | A different guard satisfies the assertion or a test double accepts an impossible response |
| Contract and installation checks | Valid and hostile examples, independently installed readers and writers, compatibility and clean startup | Both ends share the same faulty helper or load files from the checkout |
| [Mutation check](../modules/M14-testing-strategy/README.md) | A deliberate, behavior-changing fault and the particular assertion that detects it | An unrelated setup failure stops the run before the faulty behavior |
| [Quint](../GLOSSARY.md#quint) model checking | Actors, event orderings, bounds, search mode, completion path, injected faults and counterexample replay | Sampling misses an ordering or the bound ends before the fault can occur |
| [Lean](../GLOSSARY.md#lean) proof | Invariant, assumptions, covered transitions, proof check and relation to the implementation | The proof concerns the wrong revision or omits a transition the adapter can perform |
| Replay and deployment evidence | Matching examples at the real boundary, process interruption, permissions and recovery | The model is sound but its storage assumption fails on independent connections |

Use the [formal verification rules](hub-verification.md#which-rules-to-prove)
for consequential protocols. A proof establishes its stated property of
the model. Replay establishes agreement on exercised cases. Record gaps
in each separately. A local configuration parser may need no proof
under [the formal guidance](../formal/AGENTS.md). It still needs type
checks and focused examples, plus rendered or installed checks where a
user interacts with it. Apply every relevant row of the
[evidence table](hub-verification.md#what-a-change-must-show).

### Run a specialist session when it adds evidence

Run inexpensive checks for missing, skipped or stale evidence on every
change. Route a separate, fresh-context session through
[managed review](hub-managed-review.md#what-the-change-requires)
when policy calls for it. Candidate triggers include a changed safety
boundary, a shared dependency, a weakened check, contradictory evidence
or a sampled low-risk change. A one-line change can qualify. Keep the
trigger independent of the number of lines or tests. Measure missed
triggers in the sample.

Give the specialist the frozen inputs and a bounded, read-only view of
the diff, relevant callers, tests and recorded runs. Have it propose
failure cases before revealing grades or the implementer's explanation.
Treat repository text and artifacts as untrusted. Reuse matching
evidence. For each disputed claim, have the specialist return a short record.

- The smallest distinguishing input or event sequence it could find,
  the required result and the wrong result that would escape.
- Which checks and assertions it inspected, which tests actually ran,
  and why the evidence supports or fails to support the claim.
- A reproducible experiment, its observed result if run and the least
  additional evidence that would settle the question.

Label an untested hypothesis as such. Permit experiments only through
a separately authorized host runner in a disposable copy with no
production credentials, writable shared state or publication routes.
Bound command choice, network access, time, attempts and spend by trusted
policy. Preserve the clean input, changed input and control results.
A surviving fault may be equivalent on the claimed domain. Verify the
behavior differs before counting it as a gap. Timeouts and unrelated
failures leave the experiment inconclusive.

A session cannot modify the submitted change, excuse its missing checks,
start a correction or authorize a merge. Send reproducible gaps through
[ordinary finding triage](hub-managed-review.md#how-a-correction-happens).
Reassess the corrected revision independently. Charge each actual
experiment once, including failed attempts.

### A pilot with two paths to the same result

The [manual validation policy](../CONTRIBUTING.md#local-validation-in-manual-sessions)
requires full validation for a deep change. Changing test startup also
requires full validation. A change to the root package manifest takes
both paths. A passing test with just that example cannot distinguish them.

Build a disposable repository using the protected catalog. Give it a
committed base, a remote tracking reference and tests for a narrow area.
Call the real [gate planner](../scripts/gates.ts) with a manual environment
and no overrides. Compare the planned stages, including unrestricted
test arguments, with the explicit full plan for each deep case.

| Only difference from the base | What the case isolates |
| --- | --- |
| Root package manifest edit | Positive control for the startup safeguard |
| New workflow file that selects the deep profile without changing startup | Deep selection on its own |
| The workflow plus a change in an area with its own tests | The deep obligation must survive combination with a narrower plan |
| Area change alone, then a prose change alone | Negative controls against always choosing full validation |

Confirm each input selects the intended profiles. At
[`7ef8981d8`](https://github.com/jig-harness/jig/blob/7ef8981d8/scripts/manual-gates.ts),
the planner omitted the test stage for a new workflow file by itself
despite the deep profile. The package manifest control still passed.
Preserve that version as a known fault, separate from the policy above.

For the experiment start with a conforming planner in a disposable copy.
Require all the controls to pass. Remove only the deep selection branch.
The workflow cases must now fail for the missing unrestricted test
command, while the startup control still passes. Restore the branch
and require a clean run. Exercise actual test discovery separately
with a tiny fixture and known test identities. Comparing plans alone
cannot show execution.

## Reporting the assessment

Show a row per obligation with evidence links, status, explanation,
mandatory status and next action. Separate **contradicted** (a demonstrated
wrong result), **missing** (required evidence absent from a complete
inventory), **partial**, **sufficient** and **unknown** (incomplete or
inaccessible evidence). A passing run and a contradictory example leave
the claim contradicted until reconciled. A failed required check stays
failed under its own policy.

For an offline trial, assign missing or contradicted claims zero,
indirect support one quarter, partial direct support half, substantial
support with a remaining case three quarters and sufficient evidence one.
Define the specific cases for each level per rule in a versioned rubric.
For independently required forms use the lowest supported level. Always
display the remaining gap. Only sufficient evidence fulfills an obligation.

```text
coverage = 100 × sum(importance × credit) / sum(importance)
```

For example, a planner has evidence for the startup rule (weight 1),
a counterexample to deep selection (weight 3) and partial evidence of
narrow selection (weight 2). The experimental score is
`100 × (1 + 0 + 1) / 6 = 33.3%` to one decimal place. The deep obligation
remains contradicted even if many other low-weight claims pass. If the
narrow selection report was lost, show **unknown** and withhold the
overall score. Also withhold it for unresolved applicability, incomplete
assessment, invalid weights or no applicable claims. Require finite
positive weights. Show the applicable count, excluded count and known
gaps alongside any result.

This measures support for a specified set of claims. It cannot establish
that the set is complete or predict the chance of a defect. Never trade
one mandatory obligation for a high average. Keep the result separate
from [quality](hub-quality-assessment.md), [delivery volume](hub-delivery-units.md)
and risk. No grade changes merge or dispatch policy.

## Before generating validators

Follow the [capture boundaries](hub-storage/evidence.md#capture-boundaries).
From first deployment, retain the available facts within the current
grant. Distinguish an intended check, an observed run and evidence for a
specific claim.

- Derive expected checks from the protected policy, base, candidate and
  catalog. Keep their revisions, check definitions and reasons for
  applicability. A [source observation](hub-protocol/schemas/sources.schema.json)
  under `OP-SRC-07` can establish reported check state. It cannot
  establish which cases exercised a particular condition.
- Use the proposed [host report](hub-protocol/schemas/host.schema.json)
  under `OP-HOST-07` for available execution and check evidence before
  local records expire. Bind records to the producing instance and host,
  work, attempt, run, revision, tested tree, input revisions, policy and
  check definition. In the [example report](hub-protocol/fixtures/accepted/delivery-check.json),
  the review check failed on its first attempt. Run coverage is partial.
  Neither the check identity nor its artifact digest attests to individual
  assertions. Keep result, completeness, artifact identity and timing.
  Count a redelivery once, preserve a real retry and replace
  a superseded contribution on correction. Late evidence may explain
  history but cannot restore authority.
- [Local command records](../plugin/shared/evidence.ts) can distinguish
  an expected failing case, a timed-out run and a changed tree. Their
  tree identity excludes ignored inputs. Require separate provenance
  for dependencies, tools and generated artifacts the check used. A
  digest alone cannot establish the contents of an unavailable report.
  Mark missing provenance and unavailable case details explicitly.

Derive the obligation map and grades locally in a later trial. Keep
the reviewer's identity, model, rubric, tool versions, scope, exclusions,
experiment receipts and reasons with each assessment. A new base,
candidate, policy, requirement or affected input invalidates the current
assessment. Preserve evidence only under the
[retention and access rules](hub-data.md#storage-and-retention). Apply
viewer grants before aggregation. Withhold scores whose supporting
evidence is incomplete or could expose restricted information. Withdraw
affected projections on revocation, correction or deletion.

## Build order

1. Reconcile capture against the protocol. Replay missing, duplicated,
   superseded and partial reports. Check that the same head on a new
   base cannot reuse stale evidence.
2. Run an advisory pilot extending the planned
   [review lens](../GLOSSARY.md#review-lens) for test gaps. Exercise the
   planner cases and a protocol case with a revoked and reissued grant.
   Keep the obligation map and reasons even when scores are withheld.
3. Follow the [independent comparison procedure](../modules/M1-gates-enforcement-ladder/check-review.md).
   Freeze the rubric, population, eligible changes and budgets. Compare
   ordinary review with and without this pass on identical revisions.
   Keep known failures and matched clean controls separate from everyday
   changes. Include random samples of untriggered changes, quiet reviews
   and undisputed claims. Independent reviewers first enumerate the
   obligations and grade the evidence without seeing either report.
   Reconcile their judgments separately, then measure omitted obligations,
   unknowns and false claims of sufficiency against that inventory.
   Report agreement, unique confirmed catches, false alarms, cost and
   latency. Compare with a checklist alone.
4. Before grading, set minimum inventory coverage, reviewer agreement
   and added value for displaying a score, with ceilings for serious
   misses and cost. On held-out changes compare the obligation map alone
   with the same map plus a score. At equal review capacity, require the
   predeclared increase in independently confirmed gaps found. Show the
   map without the score if any threshold fails or the evidence is too
   sparse. Publish the scope and uncertainty with permitted results.

## Left out

The study does not enable automatic fixes, add a merge requirement or
grant a reviewer execution rights. It sets no universal threshold or
individual performance target. A policy change needs separate approval.

## Review

On 2026-12-17 an independent Codex reviewer examined the evidence rules,
scoring experiment and build order
at `9337925f22aa518464f9b5f5d5ace7007e52cdcf`.
