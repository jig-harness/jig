# Investigation and repair costs against review finding evidence: a study design

**What problem this solves.** Measuring only the cost of running a reviewer
omits the work that follows each finding: investigating a doubtful claim,
debating and rejecting a false alarm, reverting an unnecessary edit, or paying
for extra review rounds. A cheap reviewer can cost more downstream than a
slower one, and a resolved review thread does not establish whether the finding
was true. Before changing how reviewers present suggested patches, a team needs
a read-only way to join findings to their downstream costs and replay what
would happen if an actionable patch required supporting evidence while a claim
with a proof gap stayed a question.

This is the design of the study in backlog issue
[#3337](https://github.com/jig-harness/jig/issues/3337), part of epic
[#3334](https://github.com/jig-harness/jig/issues/3334) and grounded in the
[technical review research note](technical-review-research.md). It applies the
[Jig Procedures](procedures.md) evaluation discipline locally without depending
on a released runner. The study's experimental, read-only command is built in
[tools/review-finding-cost/](../tools/review-finding-cost/README.md). The
practice it serves lives in
[M11 § Measure the work behind a review finding](../modules/M11-process-observability/README.md#measure-the-work-behind-a-review-finding)
and
[M8 § Count the work a review creates](../modules/M8-learning-loop/README.md#count-the-work-a-review-creates).
No reviewer publication, suppression rule, patch application, spend cap, or
check retirement changes.

## How it works

### The protocol, fixed before scoring

Every decision threshold is declared before scoring in `protocol.ts` (or a
replacement `--protocol` JSON file), and the report prints a 12-character
SHA-256 digest of the canonical protocol so post-hoc threshold edits show:

- **Decision owner.** The maintainer who decides whether to run a wider
  advisory trial or leave reviewer presentation unchanged.
- **Question.** On a graded sample of ordinary changes, how much downstream
  investigation, unnecessary repair, and extra-round cost comes from review
  findings that proposed an actionable patch despite a proof gap, and how many
  independently confirmed defects (especially verified severe ones) would lose
  actionable-patch status if those claims stayed questions?
- **Sample and separation.** Ordinary changes are scored apart from positive
  and negative controls (`control-positive`, `control-negative`). Controls
  verify the measurement instrument and are never pooled into ordinary totals
  or denominators.
- **Criteria for a wider trial.** The study reports `justify-wider-trial` only
  when all predeclared conditions hold on the ordinary sample: graded sample
  size clears `minGradedSample`, spend and grading coverage clears
  `minCoverage`, unresolved or disputed claims stay at or below
  `maxUnresolvedShare`, observed proof-gap actionable patches meet
  `minProofGapPatches`, all controls pass, simulated severe and total valid
  findings lost stay within `maxSevereFindingsLost` and `maxValidFindingsLost`,
  and the conservative lower bound of avoidable responding-agent spend clears
  `minAvoidableSpendShare`.
- **Negative results and withholding.** When coverage, sample size,
  unresolved-claim share, or controls fail, the study returns `withhold` so
  insufficient evidence stays visible. When evidence is sufficient but valid
  findings lost exceed tolerance or conservative avoidable savings fall short,
  the study returns `leave-unchanged` — a negative result that settles the
  question without a live trial.

### Tracing findings without double counting

A finding is identified within a change by `(changeId, normalizedCause)`:

- **Reraises and moved anchors.** Multiple appearances of the same cause across
  revisions, rounds, or moved file/line anchors merge into one traced finding,
  preserving the full anchor and revision trail.
- **Repeated evidence.** Duplicate evidence items (by identifier or normalized
  kind and summary) are deduplicated and counted separately so repeating an
  assertion across rounds never looks like stronger proof.
- **Shared fixes and shared events.** Each reviewer run and lifecycle event is
  counted at most once in cohort totals. When a single fix or revert spans both
  an unnecessary change and a confirmed defect, or spans multiple severities,
  that boundary-crossing event is reported separately as unallocated instead of
  being double-counted or arbitrarily split.
- **Missing and orphan events.** Missing verification steps, missing terminal
  dispositions, addressed dispositions without fix events, missing independent
  verdicts, orphan events referencing unknown findings, and orphan verdicts are
  surfaced explicitly in the report.
- **Independent verdicts vs author dispositions.** Author dispositions
  (`addressed`, `rejected`, `wont-fix`, `deferred`, `moot`, `unresolved`) never
  stand in for truth. Independent grading verdicts (`confirmed`, `refuted`,
  `disputed`, `unknown`, or `ungraded`) stay separate so disputed claims are
  never folded into independently verified defects.

### Separated cost accounting

Four dimensions are always measured and reported separately:

1. **Reviewer spend** (measured model or compute cost of reviewer runs, with
   estimated readings flagged explicitly).
2. **Responding agent spend** (measured cost of downstream verification,
   disposition, fix, revert, and extra-round events).
3. **Observed human active effort** (directly observed minutes only; missing
   observations stay `null` and are never inferred from wall-clock delay).
4. **Elapsed wait** (wall-clock delay across runs and events).

Downstream waste is broken out into investigation of rejected findings,
unnecessary changes (fixes or reverts on refuted or harmful/unnecessary
findings), and attributable extra rounds (unique extra-round events plus
reviewer runs in those rounds).

### Totals, denominators, and zero confirmations

Overall and per-severity (`critical`, `high`, `medium`, `low`) tables report
observed totals alongside the denominator of distinct independently `confirmed`
findings on the same graded sample. When `confirmedFindings` is zero, or when
any measurement in that bucket is missing, the per-confirmed ratio is withheld
(`null` in JSON; explicit totals-only text in Markdown) rather than emitting
`Infinity`, `NaN`, or a silent zero. Unresolved claims, verified severe
findings, false alarms, and simulated valid findings lost are reported against
that same graded sample.

### Advisory alternative replay

The counterfactual replay tests one advisory rule without suppressing any
finding:

- A finding with supporting evidence (`reproduction`, `failing-test`,
  `code-trace`, or `spec-citation` without a proof gap) keeps its actionable
  patch.
- A finding with a proof gap (or `assertion-only` evidence) stays visible as a
  question naming the missing proof rather than an actionable patch.

Observed costs and simulated effects are printed in separate sections.
Simulated avoidable downstream cost reports a conservative lower bound
(exclusive fix, revert-or-undo, and extra-round events on prevented false-alarm
or harmful patches, keeping verification spend because answering a question
still requires checking it) and an upper bound (including shared events
touching those findings). Disputed and ungraded findings are never counted as
savings. Confirmed findings whose actionable patch had a proof gap are
conservatively counted under `validFindingsLost` (and `severeValidFindingsLost`
when severe) even though the question remains visible.

### Positive and negative controls

The bundled local example (`tools/review-finding-cost/examples/evidence.json`)
and synthetic scenarios include both control classes:

- **Positive control (`control-positive`).** A verified severe defect backed by
  a failing test stays an actionable patch with zero valid findings lost.
- **Negative control (`control-negative`).** A proof-gap false alarm is demoted
  to a question, produces zero false confirmations, and includes a long
  elapsed-wait event with `humanEffortMinutes: null` to verify that wall time
  never leaks into observed human effort.

If any control fails, the decision engine withholds judgement rather than
trusting a broken instrument.

### The audit criteria

M8 and M11 audit criteria stay unchanged. This tool is experimental and
read-only, relies on locally assembled evidence rather than a live collector,
and changes no live review policy. Revisit the audit criteria only after a
wider advisory trial validates the practice in production use.

## Build order

1. Build the read-only study tool, schema validator, lifecycle tracer,
   separated cost accounting, severity metrics, advisory replay, controls,
   synthetic scenarios, reproducible local example, and tests. Built.
2. Collect a bounded historical sample with independent grading verdicts and
   run the study to record an observation outcome (`justify-wider-trial`,
   `leave-unchanged`, or `withhold`).
3. Only if the predeclared conditions for a wider trial hold: run an advisory
   live trial that measures actual author response to questions versus patches,
   reviewer-side proof-gathering spend, and observed human effort.

## Left out

- Changing reviewer publication rules or automatically suppressing findings.
- Applying or rewriting patches automatically.
- Setting spend caps (tracked separately in #1995) or retiring checks (#3318).
- Inferring active human effort from wall-clock elapsed time.
- Changing M8 or M11 audit criteria before a live trial produces evidence.
