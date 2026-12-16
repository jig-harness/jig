# Pre-PR simplification and fresh-reader comprehension: a study design

**What problem this solves.** Semantic review can catch a defect while
overlooking duplicated state, unnecessary indirection or a single-use
abstraction. A reviewer who already knows the author's narrative can also miss
that the mechanism is hard for another maintainer to explain or safely change
later. Yet an undisciplined simplification pass can do harm: recommending
shorter diffs that discard crash-recovery guarantees or churning code on
style-only preferences. This design specifies a repeatable local study to test
whether an advisory pre-pull-request simplification challenge and an
independent fresh-reader comprehension check add value over ordinary semantic
review before anyone adds them to live review.

This is the design of the study in backlog issue
[#3335](https://github.com/jig-harness/jig/issues/3335), part of
[#3334](https://github.com/jig-harness/jig/issues/3334). It builds on the
[technical review research note](technical-review-research.md), applies the
[Jig Procedures](procedures.md) evaluation method with local frozen inputs, and
reuses the [review lenses](review-lenses.md) contract where it fits. The
experimental, read-only tool lives in
[tools/pre-pr-simplification/](../tools/pre-pr-simplification/README.md).
Existing review policy, maturity rules, publishing and merge authority remain
unchanged.

## How it works

### Protocol fixed before scoring

Every study run fixes and reports these elements before reading results:

- **Decision owner.** The maintainer who sets pre-pull-request self-review and
  review-lens practices for the repository. The study informs whether to run a
  broader trial, leave ordinary review alone or withhold judgement; it makes no
  policy change itself.
- **Question.** On the same frozen changes, does an advisory pre-pull-request
  simplification lens surface valid simplifications that ordinary semantic
  review misses — without discarding guarantees, inflating false alarms or
  harming fresh-reader comprehension — and at what latency and model cost?
- **Baseline and arms.** Two arms examine the same frozen changes:
  - `ordinary`: ordinary semantic review with the diff, bounded context, local
    explanation, author narrative and issue criteria.
  - `self-review`: the same review paired with the advisory simplification lens
    (`LENS-001@1`) under Jig's review-lens contract.
- **Controls kept separate from ordinary changes.** Every study can include
  four explicit control classes alongside ordinary pre-pull-request changes:
  - Positive controls: `redundant-state` (duplicated state or dual-write crash
    window) and `avoidable-abstraction` (single-use indirection with no second
    caller).
  - Negative controls: `necessary-complexity` (complexity protecting behaviour,
    recovery, observability or a performance constraint) and `style-only`
    (shorter lines or cosmetic syntax changes removing no concrete burden).
  Controls calibrate whether the review catches real complexity and refuses bad
  shortcuts; they are never pooled into ordinary-case prevalence.
- **Criteria for a broader trial.** Warrant a broader trial only when the
  complete ordinary sample clears its minimum, shared grading finishes within
  cost and latency limits, unknown verdicts do not outnumber decisive verdicts,
  valid simplification additions meet the predeclared minimum, valid
  simplifications lost and false alarms introduced stay within tolerances,
  shortcuts discarding a guarantee stay within tolerance (zero by default),
  zero negative controls are violated, and explanation errors on simplified
  mechanisms do not rise above tolerance.
- **Criteria for withholding judgement.** Withhold when the complete ordinary
  sample falls short of its minimum, grading failed or did not run, total cost
  or latency exceeded predeclared limits, or unknown verdicts outnumber
  decisive verdicts. A negative result that is not withheld settles the
  question as `leave-ordinary-review-alone`.

### Review lens contract fit and boundary

The [review lenses](review-lenses.md) contract fits the **simplification
challenge** well:

1. `tools/pre-pr-simplification/lenses/LENS-001-simplification.md` uses the
   standard repository lens format (`id: LENS-001`, `version`, `rules`,
   `lever: ~`, `trigger`, `evidence: burden-alternative-and-guarantees`, and
   the `## Look for`, `## Not a finding` and `## Evidence` sections), verified
   by `plugin/skills/review/scripts/lens-file.ts` (`parseLens`).
2. `selectLens` and `lensBrief` determine applicability and assemble the
   comment-only brief on matching diffs.
3. `rate()` from `lens-verdict.ts` caps every finding's effective severity at
   `WARNING` (advisory, never automatic blocking) and demotes unverified
   findings to `INFO`.

The **fresh-reader comprehension check** sits outside the lens contract. A
review lens emits defect findings (`file`, `line`, `severity`, `fix`); a
comprehension check withholds the author's narrative and prior reviewer
conclusions, asks a fresh reader to explain the mechanism's ownership, critical
state transition and failure recovery, and verifies those answers against
independently established facts. Keeping comprehension as a separate
whitelisted packet avoids forcing comprehension questions into a defect schema.

### Simplification finding rules

Every simplification finding must provide:

1. **Concrete burden** — the specific extra state, dual-write failure window
   or unused indirection layer.
2. **Concrete smaller alternative** — the direct mechanism that replaces it.
3. **Grounded evidence** — `path:line` (or `path:-line` for removed lines)
   verified inside the case's diff hunks or bounded code context.
4. **Four guarantee checks** — explicit assessments with notes for
   `behaviour`, `recovery`, `observability` and `performance` (`not-applicable`
   is permitted for `performance` when no performance constraint applies;
   `not-checked` is incomplete and earns no credit).

Any finding whose guarantee check reports `changed` or whose independent grader
verdict is `lost-guarantee` is rejected as a shortcut that discards a
guarantee. Any `style-only` or `shorter-diff-only` finding earns zero credit
and counts as a false alarm. Even if a grader mistakenly labels a
guarantee-dropping, style-only or structurally incomplete finding
`valid-simplification`, the grader step refuses credit and records the
contradiction.

### Fresh-reader comprehension and proxy separation

The fresh-reader packet is built strictly by whitelist from the frozen diff,
bounded code context and any local explanation that travels with the artifact.
Author narrative, prior reviewer conclusions, issue text, control labels,
guarantees, established facts and simplification findings never enter it. The
packet's SHA-256 digest depends solely on the artifact, local explanation and
three fixed questions (`ownership`, `criticalStateTransition`,
`failureRecovery`), so changing withheld fields cannot change the packet or its
digest. Explanations must carry the matching digest; stale or mismatched
digests are refused and reported.

Each explanation declares `readerKind` (`model-proxy` or `human`). Model
proxies and measured human comprehension are tallied and reported separately
and never pooled. Model-proxy runs can catch gross obscurity cheaply during
local trials, but they never stand in for measured human comprehension; when a
study runs with zero human readers, the report states explicitly that a broader
trial must include measured human comprehension.

### Unlabeled grading, cost and missing evidence

Equivalent simplification findings across arms are normalized, merged and
shuffled deterministically with a recorded seed, with `arm` and `controlKind`
removed from the grader view. Comprehension checks strip `controlKind` and
`readerKind` before grading. Missing or duplicate verdicts become `unknown` and
are listed by identifier. Every attempt across `ordinary`, `self-review`,
`fresh-reader` and `grade` — including failed attempts and retries — counts
toward total latency and model cost against predeclared limits. Cases with
missing diffs, malformed hunks, missing established facts, missing guarantees,
truncated context, failed attempts or missing packet-bound explanations are
reported explicitly and excluded from paired counts.

### Why M7 and M8 audit criteria stay unchanged

The practice is advisory and its tooling is experimental. Adding a live seed
lens or audit criterion before an observation on real repository history clears
the trial bar would enforce an unproven check, violating Jig's rule against
bringing in unproven dials
([AGENTS.md](../AGENTS.md#writing-conventions-mandatory)). Once a real-history
study supports a broader trial and M8 measures precision and downstream cost,
the repository can decide whether to promote a lens or add an audit criterion.

## Build order

1. The local study tool, experimental `LENS-001` contract integration,
   positive/negative controls, checked-in replay examples and M7 link.
2. Run the study on a frozen sample of real pre-pull-request changes (with
   separate model-proxy and human comprehension readers) and record the outcome
   and evidence gaps.
3. Only if the criteria for a broader trial hold: run a measured human
   comprehension trial and track marginal precision and rework cost in M8
   before considering any live review lens.

## Left out

- **Mandatory rewrites, aesthetic scoring and automatic blocking.** All
  simplification findings stay advisory (`WARNING` cap); style-only rewrites
  earn zero credit.
- **Pull request description accuracy.** Comparing a diff against its author's
  description is owned by [#3316](https://github.com/jig-harness/jig/issues/3316)
  and [tools/blind-reading/](../tools/blind-reading/README.md).
- **A model runner or released Procedures runner.** The tool reads local frozen
  JSONL/JSON files and never calls a model or forge.
- **Changes to existing pilot, maturity rules, publishing or merge policy.**
  All remain untouched.

## Review

The study tool and its checked-in demonstrations are implemented by this pull
request. Running it on frozen repository changes remains the next step.
