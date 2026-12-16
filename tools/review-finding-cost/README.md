# Review finding investigation and repair cost study

The price of generating a review finding leaves out what happens next: time and
model spend spent checking the claim, rejecting a false alarm, reverting an
unnecessary edit, or running extra review rounds. A cheap reviewer can become
expensive once downstream work is counted, and closing a thread does not prove
whether the underlying claim was right. This tool joins review findings to
their downstream lifecycle and independent grading verdicts, then replays an
advisory alternative in which a claim with a proof gap stays a question and an
actionable patch requires supporting evidence.

It is **experimental and read-only**. It reads bounded local JSON files, writes
nothing, makes no network or model calls, and changes no reviewer publication,
suppression rule, patch application, spend cap, or check retirement. It ships
with no release and is not a maturity requirement. Its protocol lives in the
[review finding cost study design](../../design/review-finding-cost-study.md);
the practices it serves live in
[M11 § Measure the work behind a review finding](../../modules/M11-process-observability/README.md#measure-the-work-behind-a-review-finding)
and
[M8 § Count the work a review creates](../../modules/M8-learning-loop/README.md#count-the-work-a-review-creates).

## Reproducible local example

Run the bundled synthetic local example to reproduce a complete demonstration report with
ordinary changes, reraises, moved anchors, repeated evidence, a shared fix, a
disputed claim, unobserved human effort beside a two-hour wait, a missing
verification event, and separate positive and negative controls:

```sh
bun tools/review-finding-cost/study.ts \
  --evidence tools/review-finding-cost/examples/evidence.json \
  --evidence-kind synthetic \
  --protocol tools/review-finding-cost/examples/protocol.json
```

Add `--json` to emit the structured JSON report instead of Markdown text.

## Usage

```sh
# An observation from your own local evidence file.
bun tools/review-finding-cost/study.ts --evidence evidence.json

# The same, with a predeclared protocol file, as JSON.
bun tools/review-finding-cost/study.ts \
  --evidence evidence.json --protocol protocol.json --json

# A demonstration on synthetic data.
bun tools/review-finding-cost/study.ts --scenario proof-gap-savings
```

Built-in scenarios: `proof-gap-savings`, `severe-loss`, `zero-confirmations`,
`incomplete-evidence`, and `complex-lifecycle`. A demonstration states in its
first line that it runs on synthetic data and observes no real repository.

Exit codes: `0` with the report; `2` on a usage error, an unreadable file, or
an invalid evidence or protocol file (naming every field at fault).

| Option              | Default            | What it sets                                                                                                                     |
| ------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `--evidence <file>` |                    | A `review-finding-cost-evidence/v1` JSON file (an observation)                                                                   |
| `--scenario <name>` |                    | A synthetic demonstration (`proof-gap-savings`, `severe-loss`, `zero-confirmations`, `incomplete-evidence`, `complex-lifecycle`) |
| `--protocol <file>` | `DEFAULT_PROTOCOL` | Replace every predeclared protocol threshold as a whole                                                                          |
| `--json`            | off                | Print the structured JSON report                                                                                                 |

## How the report accounts for findings and cost

- **Stable finding identity.** Findings are traced by `(change, normalized cause)`
  across revisions and rounds. Reraises and moved file/line anchors attach to
  one traced finding; repeated evidence items are deduplicated so evidence
  strength is never inflated.
- **No double counting on shared work.** Every reviewer run and downstream
  lifecycle event is counted at most once in cohort totals. When a shared fix
  spans both an unnecessary change and a confirmed defect, or spans multiple
  severities, the boundary-crossing event is reported separately as unallocated
  rather than summed twice or guessed.
- **Disputed claims stay separate from independently verified ones.** Author
  dispositions (`addressed`, `rejected`, `wont-fix`, `deferred`, `moot`,
  `unresolved`) are cross-tabulated against independent grading verdicts
  (`confirmed`, `refuted`, `disputed`, `unknown`, `ungraded`). Only
  independently `confirmed` findings enter the denominator of cost per
  confirmed finding.
- **Four separated cost dimensions.** Reviewer spend, responding agent spend,
  observed human active effort, and wall-clock elapsed wait are always kept
  separate. Active human effort is read only from explicit `humanEffortMinutes`
  measurements (`null` stays missing) and is never inferred from elapsed wait.
- **Totals and denominators by severity.** Overall and per-severity rows
  (`critical`, `high`, `medium`, `low`) report observed totals alongside their
  denominators. When zero findings are independently confirmed, or when any
  measurement in the bucket is missing, the ratio is withheld and observed
  totals are shown instead of `Infinity` or `NaN`.
- **Observed costs vs simulated advisory alternative.** The counterfactual
  replay keeps any claim with a proof gap as a question naming the missing
  proof and requires supporting evidence for an actionable patch. It reports
  simulated avoidable responding spend, human effort, extra rounds, and valid
  findings lost (including verified severe defects) in their own section with
  conservative low/high bounds and explicit assumptions.
- **Positive and negative controls.** Controls (`control-positive` and
  `control-negative`) verify that well-evidenced severe defects stay actionable,
  proof-gap false alarms are demoted to questions, and wall-time-only waits
  never leak into observed human effort. Controls are reported separately and
  never pooled into ordinary sample counts or denominators.

## The protocol

Every threshold is declared before scoring in [protocol.ts](protocol.ts) (or
replaced whole via `--protocol`). The report prints a 12-character SHA-256
digest of the canonical protocol so post-hoc threshold edits are visible.

| Setting                  | Default                              | Meaning                                                                            |
| ------------------------ | ------------------------------------ | ---------------------------------------------------------------------------------- |
| `decisionOwner`          | `the repository's review maintainer` | Who decides whether to run a wider trial                                           |
| `minGradedSample`        | `4`                                  | Minimum graded ordinary changes before judging                                     |
| `minCoverage`            | `0.8`                                | Minimum share of ordinary changes with complete spend and grading                  |
| `maxUnresolvedShare`     | `0.25`                               | Maximum share of ordinary findings that may remain unresolved or disputed          |
| `severeLevels`           | `["critical", "high"]`               | Severities counted as verified severe defects                                      |
| `maxSevereFindingsLost`  | `0`                                  | Maximum verified severe findings tolerated as lost from actionable patches         |
| `maxValidFindingsLost`   | `0`                                  | Maximum total confirmed findings tolerated as lost from actionable patches         |
| `minAvoidableSpendShare` | `0.2`                                | Minimum conservative share of observed responding spend avoided to justify a trial |
| `minProofGapPatches`     | `2`                                  | Minimum observed proof-gap actionable patches needed to evaluate the rule          |

## What this cannot claim

- Historical replay cannot prove how authors will respond to a question versus
  an actionable patch in live review.
- It does not measure any extra reviewer spend needed to gather stronger proof
  before posting a patch.
- Missing measurements and unobserved human effort stay unknown; elapsed wait
  never stands in for active work.
- No live reviewer policy, suppression rule, spend cap, or check status changes.

## Layout

| File           | Role                                                                                                      |
| -------------- | --------------------------------------------------------------------------------------------------------- |
| `protocol.ts`  | Predeclared thresholds, validation, and canonical SHA-256 digest                                          |
| `evidence.ts`  | Strict `review-finding-cost-evidence/v1` schema and boundary validator                                    |
| `trace.ts`     | Lifecycle tracer by change, revision, and stable cause; deduplication and missing-event detection         |
| `costs.ts`     | Separated reviewer spend, responding agent spend, observed human effort, and elapsed wait accounting      |
| `metrics.ts`   | Totals, cost per independently confirmed finding by severity, and disposition/verdict cross-tab           |
| `replay.ts`    | Counterfactual advisory replay (proof gap stays a question; actionable patch requires proof)              |
| `decision.ts`  | Trial-justification verdict (`justify-wider-trial`, `leave-unchanged`, `withhold`) and control checks     |
| `report.ts`    | Structured JSON and plain-text Markdown report renderer                                                   |
| `scenarios.ts` | Synthetic demonstrations covering controls, zero confirmations, incomplete data, and lifecycle edge cases |
| `study.ts`     | Read-only command-line entry point                                                                        |
| `test-fixtures.ts` | Compact builders for synthetic evidence fixtures shared by tests                                      |
| `examples/`    | Bounded local example dataset and protocol for direct reproduction                                        |

Run the tests from the repository root with `bun test tools/review-finding-cost`.

## Why the audit criteria stay as they are

The [audit skill](../../plugin/skills/audit/README.md) scores observable facts
a repository can already adopt. This study is experimental and read-only, has
no live collector or validated wider trial yet, and changes no review or merge
gate. Existing M8 and M11 criteria stay unchanged until a live trial validates
a practice worth requiring.
