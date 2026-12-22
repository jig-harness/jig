# Carrying a delivery goal to an outcome check: a study design

**What problem this solves.** A feature can pass its tests and live
verification while the problem that justified it persists. Delivery closes
the pull request and the tracker item; live verification says the change
works where it was deployed now; but the intended effect may only be
measurable over weeks after the merge. The proposed Procedures
[outcome record](procedures.md#findings-and-follow-up) already holds a
baseline and a later check. Delivery needs a way to hand over the intended
effect before the change lands and recover its result after, without a
second ledger and without keeping a pull request open.

This is the design of backlog issue
[#3317](https://github.com/jig-harness/jig/issues/3317), one of the
studies of where autonomous delivery needs a person
([#3314](https://github.com/jig-harness/jig/issues/3314)). The study's tool
is built, as an experimental and read-only command:
[tools/outcome-check/](../tools/outcome-check/README.md). The practice it
serves is in [M6](../modules/M6-feature-delivery-pipeline/README.md), [M7](../modules/M7-pr-lifecycle-review/README.md)
and [M11](../modules/M11-process-observability/README.md). The outcome
record is the Procedures record. No delivery closure, dispatch decision or
tracker write changes.

## How it works

### The protocol, fixed before the intervention

A [delivery goal](../GLOSSARY.md#delivery-goal) states what the change is
meant to achieve, and it is captured at shaping before the change ships,
never after the result is known. A study states these before it reads a
figure, and its record keeps them:

| Captured field | What it fixes before the intervention |
| --- | --- |
| Intended effect | The product effect as an observable signal, in plain language, so later data cannot choose the effect |
| Scope | What the change touches, so the later check reads the same scope |
| Baseline | Value, unit and baseline window measured before the intervention |
| Expected direction | Increase or decrease, named before the result, so improvement is not chosen afterwards |
| Tolerance for regressions | Share of the baseline value a move must exceed to read as improved or regressed; moves within it read as inconclusive |
| Comparison window | A bounded window after the intervention, the same scope and comparable length, when the result is read |
| Owner | Who answers for the goal and reads the result, named before delivery |
| Due date | No earlier than the comparison window ends; the objective date by which a live result is expected |
| Conditions for reconsidering the decision | When the goal, its owner or the decision is revisited (a baseline change, a scope change, a new signal) |

A goal that cannot name any one of these is refused when it is captured.
The record carries no capture time, so the study cannot verify that the
fields were written before the intervention: it reports the capture timing
as unverified, and a live handoff would need trustworthy capture evidence. A
repository chooses any product signal it can measure and provides bounded
evidence for it; the study prescribes no signal and collects no telemetry.

**When no outcome check is owed.** A change may owe no outcome check: an
internal refactor with no observable product effect, a documentation or
build-tooling change with no runtime product signal, or a goal already
recorded for the same intervention and scope. The handoff then states a
reason in words another person can check; a blank reason is refused, and
so are a goal and a no-check reason together, or neither. Live
verification is a different question: it asks whether the change works
where it was deployed at the merge, and an outcome check asks later
whether the intended effect held over the comparison window.

**What the tool reports.** The study reads one handoff record as JSON; a
record that cannot be read names the field and what it expected, so
malformed input never reads as a change that owes nothing. It reports the
capture, whether an outcome check is owed, the one outcome record, the
comparable windows, the verdict and the later reviewer's recommendation. A demonstration says so in its first
lines; only a handoff record says anything about a change.

### One link to the Procedures outcome record

This handoff is a proposal: no follow-up arm performs it, and the tool only
simulates the link without reading a Procedures store.

The delivery goal enters at shaping in [M6](../modules/M6-feature-delivery-pipeline/README.md#where-the-delivery-goal-enters),
which names the goal and its owner before delivery; the epic decomposition
carries them into the issue, and the pull request names the same goal. The
post-merge [follow-up](../GLOSSARY.md#post-merge-stage) hands it on without
waiting for the result: it records the obligation as owed and links the
intervention once to the Procedures
[outcome record](procedures.md#findings-and-follow-up), then ends as a normal
[follow-up arm](../GLOSSARY.md#follow-up-arm). Normal delivery closure —
tracker state, the epic rollup, deferred findings, out-of-tree work,
temporary scaffolding and the next step — stays separate from the
measurement which may take weeks, and the pull request does not stay open
for it.

The link is keyed by the repository and the change identity. The first
handoff adds the outcome record; replaying the same handoff returns the
same record and adds no second obligation. The outcome record's status is
one of:

- **pending** before the due date, when no live observation inside the
  comparison window exists;
- **overdue** once the due date passes with no live observation;
- **improved** when the outcome moves in the expected direction beyond
  tolerance after a comparable comparison window;
- **regressed** when the outcome moves the wrong way beyond tolerance;
- **inconclusive** when the outcome stays within tolerance of the
  baseline, or when the admission windows or the observations prevent a
  verdict.

The outcome is one value for the whole comparison window, aggregated by the
signal's own rule (a share is computed over the window's combined
denominator, not averaged across samples). More than one live window value
prevents a verdict; a repeat observation is not a window value. Nothing
observed after the moment asked about is read.

A live repeat observation that names a closed finding reopens that finding
as a recurrence. It records no second intervention and triggers no fix of its
own; only the finding is reopened. Historical replay appears in the
report but never settles a live obligation: a goal observed only by a
historical replay stays pending before its due date and overdue after it,
never improved, regressed or inconclusive.

### Comparable windows through overlap-aware admission

A verdict compares a baseline window with a follow-up window only through
the measures [overlap-aware admission](overlap-aware-admission.md) already
uses: merged pull-request conflict share, validation waits and completed
work. The baseline window ends before the intervention and the comparison
window starts after it, so the windows never overlap. Both windows report
all three measures, and the completed work is the denominator under the
same name in both; a missing or changed denominator prevents a verdict,
as do a missing or impossible measure, overlapping windows, windows of
unequal length or a workload that shifted beyond tolerance. By default the
conflict share must stay within 0.05, and the window length, completed
work and validation waits each within 25% of the baseline window; a repository can
tighten those limits for its own signal. A prevented verdict is
inconclusive with the reason named.

The completed-work denominator matters most: a merged pull request is one
entry of the forge's list of merged pull requests, and a change in what
counts as completed work leaves the comparison without a shared
denominator. The conflict share comes from
[M11's runnable form](../modules/M11-process-observability/README.md#runnable-form),
and validation waits are bounded by validation capacity
([overlap-aware-admission.md § Validation capacity](overlap-aware-admission.md#validation-capacity)).

A deployment can pass while the outcome is worse: the tests, the change
areas' post-deploy actions and live verification can all succeed, and a
comparable comparison window can still show the expected effect moved the
wrong way beyond tolerance. The study then reads **regressed**, beside
the passing delivery closure, and nothing is reverted.

### Independent review, with no automatic reversal

A later [reviewer](../GLOSSARY.md#outcome-check) inspects the recorded
evidence independently: they are not the goal's owner (nor a member of the
owning team) and they name the evidence they read (the outcome record, the
comparison window and the admission measures). The study compares
normalized names (ignoring case and a leading `@`) between the reviewer,
any declared `teams` on the review record, and the goal's owner, refusing a
match as not independent. Because the read-only tool reads one local record
and consults no directory, it cannot verify team membership or identity
aliases on its own: when no match is found, it reports reviewer
independence as unverified, and a live handoff would need directory-backed
membership verification. They record their own recommendation, one of the
following; the action the verdict alone suggests is shown apart from it and
is nobody's judgement:

- **retain** an improvement;
- **revisit** a pending, overdue or inconclusive result;
- **revert** a regression.

The recommendation is advice to a person. Nothing in the study or the
follow-up reverses a change, merges, closes an item or changes a dispatch
decision automatically; a passing deployment with a regressed outcome is
reported as regressed and left for a person to act on.

### Demonstrations

`--scenario` builds synthetic handoff records and reads them through the
same path as a handoff file. They show the rule's behaviour on a known
record; they observe no line.

- **improved**: a complete goal with comparable windows, a passing
  deployment and one live observation inside the comparison window reads
  improved, links one outcome record on first handoff and none on replay,
  and an independent reviewer recommends retaining it.
- **worse**: a passing deployment with a worse outcome reads regressed;
  the independent reviewer recommends reverting it, and no automatic
  reversal follows.
- **inconclusive**: a missing completed-work denominator prevents a
  verdict.
- **changed-denominator**: a changed completed-work denominator prevents a
  verdict.
- **skewed**: a conflict share that moved beyond tolerance prevents a
  verdict.
- **reopen**: a repeat observation reopens a closed finding without
  triggering its own fix.
- **replay**: a historical replay is reported and leaves the live
  obligation pending; it never settles it.
- **pending** and **overdue**: no live observation before and after the
  due date.
- **no-check**: a change with no measurable product effect states why no
  outcome check is owed, and no outcome record is linked.

### The audit criteria

[M6's](../plugin/skills/audit/criteria/M6-feature-delivery-pipeline.yaml),
[M7's](../plugin/skills/audit/criteria/M7-pr-lifecycle-review.yaml) and
[M11's](../plugin/skills/audit/criteria/M11-process-observability.yaml)
audit criteria are reviewed and stay as they are. The delivery goal
handoff is advisory practice; its only tooling is experimental under
[tools/outcome-check/](../tools/outcome-check/README.md), and a criterion
would score repositories on a measurement no line has yet validated, or
require an experimental command, which the rule against unproven dials and
the boundary for experimental tooling keep out
([AGENTS.md](../AGENTS.md#writing-conventions-mandatory)). Each module was
reviewed in turn:

- **M6** names the stages, their templates, the per-stage review and the
  design-loop feedback; the delivery goal and its owner enter at shaping
  and epic decomposition as practice. No M6 criterion asks for a goal
  record, so none changes.
- **M7**'s `post-merge-obligations-settled` settles each class of
  obligation as owed or not owed with evidence. The outcome check is not a
  new follow-up class and stays separate from live verification; its
  result is recorded later in Procedures' outcome record. No M7 criterion
  changes.
- **M11** stays focused on delivery process metrics: its registry holds
  review outcomes, gate results, cycle times and deploy results. A product
  outcome check is a product signal in the Procedures outcome record, not
  an M11 event or metric, so no M11 criterion changes.

The criteria are reviewed again if a study's result leads to a live
handoff, a new follow-up arm or a plugin record.

## Build order

1. The study: the protocol, the tool, its demonstrations, the practice in
   M6, M7 and M11, and the glossary terms. Built.
2. Run the study on a real change with a measurable goal: capture the
   goal before the intervention, hand it on in the post-merge follow-up,
   and recheck it after the comparison window. Record the result on the
   issue — improved, regressed or inconclusive, or the reason no check was
   owed, with the evidence gaps.
3. Only after a result: design the live handoff as a follow-up arm or a
   Procedures record field, and a read-only view for the later reviewer.
   Register any plugin record in
   [RECORDS.md](../plugin/RECORDS.md) before shipping it.
4. Only then: consider an audit criterion once a line has validated a live
   handoff.

## Left out

- **Mandatory analytics for every change.** A change with no measurable
  product effect states why no outcome check is owed.
- **A product telemetry collector.** The repository chooses its own signal
  and provides bounded evidence; the study reads a handoff record and
  calls nothing.
- **A second scheduler or ledger.** The link goes to the Procedures
  outcome record, one per intervention, with no new store.
- **Keeping a pull request open for a delayed result.** Normal delivery
  closure does not wait for the measurement.
- **Automatic reversal.** A reviewer's recommendation is advice to a
  person; nothing reverts or merges automatically.
