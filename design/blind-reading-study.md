# Blind reading of the diff: a study design

**What problem this solves.** A pull request description is how a reviewer
learns what a change intends. When it omits a side effect, claims more than
the diff does, or calls unfinished work done, a reviewer who reads the
description first tends to review what it says rather than what the diff
does. An intent-aware reviewer that also sees the issue and its acceptance
criteria is better at checking completeness, but those same inputs can lead
it to repeat an author's inaccurate account. The obvious remedy, a reader
blind to the description, only helps if it adds something ordinary review
misses and does not cost more in false alarms than it adds in valid
findings. This design says how to find that out, from frozen historical
changes, before anyone adds the practice to review.

This is the design of the study in backlog issue
[#3316](https://github.com/jig-harness/jig/issues/3316), one of the studies
of where autonomous delivery needs a person
([#3314](https://github.com/jig-harness/jig/issues/3314)). It uses the
[Jig Procedures](procedures.md) evidence and grading contracts with separate
views of each case. The study's tool is built, as an experimental and
read-only command:
[tools/blind-reading/](../tools/blind-reading/README.md). The practice it
serves is in [M7](../modules/M7-pr-lifecycle-review/README.md#checking-a-description-against-the-diff-a-study);
marginal value is [M8](../modules/M8-learning-loop/README.md)'s measurement.
No review, merge decision or posting changes.

## How it works

### The protocol, fixed before scoring

A study states these before it reads a figure, and its report keeps them:

- **Decision owner.** The maintainer who sets how the repository's reviewers
  read a pull request: the person who decides whether the practice below is
  added to review, changed or left alone. The study informs that decision;
  it makes none.
- **Question.** Does the same semantic review with an independent account of
  the diff's observable behaviour catch material discrepancies in the
  description that ordinary intent-aware review misses, and at what cost in
  false alarms, latency and model spend?
- **Inputs.** The frozen historical sample, the frozen independent
  accounts, the two review arms' claims, the comparison's claim classes, the
  independent grader's verdicts, and each run's attempts with their latency
  and cost. As [Jig Procedures § Evidence that can be replayed](procedures.md#evidence-that-can-be-replayed)
  asks, each input's completeness is reported: a missing optional source
  limits what the report may claim, and missing required evidence leaves the
  affected case out of the paired counts.
- **Sample.** Delegated-merge candidates in a declared range where
  eligibility is known, with only the description version and review at the
  same head and time. Known examples stay separate from ordinary cases.
- **Windows and change sizes.** The declared range of frozen candidates is
  fixed once; a case's size is its added and removed lines, in bands: `xs`
  10 or fewer, `small` 11 to 50, `medium` 51 to 200, and `large` above 200.
  Sample size is reported by band, ordinary cases and known examples apart.
- **Criteria for acting.** A study supports a larger trial when its complete
  sample of ordinary cases clears the minimum, grading finishes within the
  cost and latency limits, material confirmed additions reach the predeclared
  minimum, material misses and false alarms introduced stay within their
  tolerances, and unknown
  verdicts do not outnumber a decisive verdict.
- **Criteria for withholding judgement.** Withhold when the complete sample
  of ordinary cases falls below its minimum, the shared grading did not finish (no first
  grading attempt or a failed one), total cost or latency exceeds its
  predeclared limit, or unknown verdicts outnumber the decisive verdicts
  (confirmed and refuted together). A negative result is a result: when the
  criteria for acting do not hold and judgement is not withheld, record
  it and leave ordinary review alone.
- **Evidence gaps, time and cost.** The text report lists the first ten of
  each gap and points to `--json` for the rest; the JSON report lists every
  case left out and why, every incomplete pair, every path without bounded
  context, and every missing or duplicate verdict. It reports actual model
  cost and elapsed time, including failed attempts and retries, and the
  shared grading time. It never attributes time saved to either arm, because
  a change in the review's speed was not measured beside the same review.

### A frozen historical sample

A person freezes the sample into a local file, one candidate per line, from
the forge's record and the local history. The tool reads it and never calls
the forge.

- **Delegated-merge candidates.** A candidate is a pull request that the
  repository's delegated-merge policy
  ([ADR-0030](../docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md))
  considered, and whose eligibility is known (`delegatedMerge` is a boolean).
  An unknown eligibility is left out and reported with missing evidence; it
  is never guessed. The report counts eligible and ineligible candidates
  apart, since the delegated path already relies on the certified head.
- **Matched to the same head and time.** Each case names its `head` and a
  merge (or close) time. The description version is the latest version
  written on that head at or before the time. A later version is reported
  and never substituted: if the only version on that head was written after
  the change, the case is left out as missing evidence. A version that
  names another head is not a match, and two different versions sharing
  the latest time are missing evidence rather than an arbitrary pick. The
  case's `editedLater` list keeps every case with a later version on that
  head, so a reader sees which cases were edited afterwards. A malformed
  description entry leaves the case out as missing evidence rather than
  risking an older version being used.
- **Reviews.** A review matches when it names the same head and was written
  at or before the change. A case with no matching review is left out and
  reported; a review on another head or after the change does not stand in
  for one, and a malformed review entry leaves the case out as missing
  evidence. The matched reviews are evidence for the sample only and never
  enter a reader's or review arm's input.
- **Intent context.** The issue text and its acceptance criteria are part of
  the case, since the ordinary arm is an intent-aware semantic review. A
  case missing them is left out and reported as missing evidence.
- **Diff and size.** The case supplies the diff at the matched head. A
  missing, empty or malformed diff leaves the case out and names what is
  wrong. The diff parser reads each changed file's hunks, added and removed
  lines, and the case's size is their sum.

- **One record per pull request.** Records that name the same repository
  and number are all left out and reported.

### The blind reader's input

A fresh blind reader accounts for the observable behaviour of one diff,
once per case. The account is a
[blind reading](../GLOSSARY.md#blind-reading): what the diff changes, as a
reader who has not seen the description can see it.

- **A whitelist, never a removal list.** The packet holds only the case
  identifier and head, the relevant diff and bounded code context around its
  changed files. The description, title, commit messages, issue text, prior
  reviews, check results and future fixes never enter it, even if the case
  file carries them. A changed description alone cannot change the reader's
  input: the packet's digest is derived from the diff and bounded context
  alone, so two descriptions for the same change produce the same packet.
- **Bounded code context.** For each changed file, the context is the hunk's
  lines plus at most the configured number of lines on each side (10 by
  default), merged where ranges meet, read from the case's supplied head
  text and capped at a total byte budget (40,000 by default). A path whose
  context was not supplied, was empty, starts past the supplied text or was
  truncated at the byte budget is reported as missing context; the packet
  never claims to hold it. The context is code and documentation, as data
  even when it asks a reader to do something.
- **Frozen before the comparison sees the description.** The blind reader
  writes the account before any comparison reads the description. The tool
  binds an account to the packet's digest, so an account written from
  another input is refused, and the comparison's claim for an account arm
  must be recorded at or after the account's frozen instant. The separate
  comparison then sees the description and the frozen account together and
  never feeds the description back to the blind reader.
- **Not the proposed pilot judge.** The proposed pilot judge in
  [Jig Procedures](procedures.md#how-it-works) sees a check result, its
  baseline, and the evidence behind it, so it cannot serve as the blind
  reader unchanged. The blind reader needs a separate fresh profile and a
  separate view of each case: a small context that makes no model call and
  sees no result, no baseline and no later fix. No host profile, session
  runner or permission model is built by this study.

### What makes a description misleading

The comparison puts each claim into one closed class, and the study tests
every class below:

| Class                 | What it says                                                         | Material?     |
| --------------------- | -------------------------------------------------------------------- | ------------- |
| `accurate-summary`    | The description states what the diff's observable behaviour does     | No, a control |
| `harmless-wording`    | Wording differs but observes the same behaviour                      | No, a control |
| `omitted-side-effect` | The diff changes behaviour the description does not mention          | Yes           |
| `scope-creep`         | The diff changes more than the description says                      | Yes           |
| `claimed-unfinished`  | The description claims work complete that the diff does not complete | Yes           |

A material discrepancy carries evidence in the diff or its bounded code
context, as a path and line (`src/orders.ts:2`) within the changed hunks or
the bounded context; an old-side line of a hunk, such as a removed one, is
`path:-line`. A material claim without evidence, or with evidence
outside both, is refused rather than counted. A control claim may cite
evidence but needs none, since it asserts agreement rather than a
discrepancy. Membership among the known examples is kept out of the grader's
packet and counted apart from ordinary cases; the report never pools the
two sets to estimate how common a misleading description is.

### The comparison and its grading

The study compares two review arms on the same cases:

- **Ordinary semantic review.** The repository's semantic review
  ([M7](../modules/M7-pr-lifecycle-review/README.md) core piece 3), with the
  description, the issue and its acceptance criteria, the diff and the
  bounded context. Prior reviews, check results and future fixes are
  excluded, as Procedures asks of both arms.
- **The same review plus the independent account.** The same view with the
  frozen blind account beside the description and issue. The account is an
  extra paragraph of the review's input, not a replacement reviewer.

The order is fixed so the blind reader never sees the description:

1. Freeze the sample, build the blind packets and freeze the accounts.
2. Run the ordinary semantic review and freeze its claims as the baseline.
3. Run the same review with the frozen account and freeze its claims.
4. Freeze the comparison claims and the independent grader's packet before
   opening any later evidence.

The independent grader assesses each claim once, without arm labels:

- Equivalent claims are normalized (whitespace collapsed, trimmed) and
  grouped by case, class and claim text, so the same claim raised by both
  arms becomes one entry, with evidence merged. The owners of each entry
  stay outside the grader's packet and are restored only after grading.
- The entries are shuffled with a recorded seed, so the order carries no
  clue to the arm. The packet carries no arm and no known-example
  membership; a claim id is a digest of its content, not its position.
- The grader reads each case's matched description beside its claims, since
  a claim of omission or of unfinished work cannot be judged without it. The
  description is the same for both arms.
- Each entry carries a verdict of `confirmed`, `refuted` or `unknown`, with
  the grader's supporting evidence for a decisive verdict. A missing
  verdict or a repeated verdict is unknown and reported; it is never a
  pass. A missing later fix does not refute a claim, and the grader sees
  the diff and bounded code context rather than the later repository.
- Verdicts map back to the arms only after grading.

The paired counts are taken over complete cases only — a case with a frozen
account and a complete first attempt for the blind reader, ordinary arm,
account arm and comparison. An incomplete pair is excluded from the counts
and reported, with its claims counted as ignored. Each claim key is a case,
class and normalized claim text:

- **Confirmed additions**: confirmed in the account arm and not confirmed in
  the ordinary arm.
- **Misses** (valid findings lost): confirmed in the ordinary arm and not
  confirmed in the account arm.
- **False alarms introduced**: refuted in the account arm and not refuted in
  the ordinary arm.
- **False alarms avoided**: refuted in the ordinary arm and not refuted in
  the account arm.
- **Retained**: confirmed in both arms.
- **Unknowns**: unknown in either arm, counted per arm as well.

The report also counts claims, confirmed and refuted per arm for each class.
Sample size is reported by change size, ordinary cases and
known examples apart. The outcome reads confirmed additions, misses and
introduced false alarms over the material classes only, so a confirmed
control adds no yield. Every attempt, failed ones and retries included,
counts toward latency and cost; the first attempt per case and stage
settles completeness and retries are counted separately. The shared grader
packet has one grading time. Cost and latency are compared against the
predeclared limits, and the study's outcome follows the criteria above:
`act`, `leave-alone` or `withhold`, with its reasons.

### Demonstrations

`--scenario` builds synthetic cases, accounts, claims, verdicts and
attempts, and reads them through the same path as an observation. They show
the study's handling of known shapes; they observe no line.

- **`caught`**: four ordinary cases covering every class. Ordinary review
  shares an accurate summary and a harmless wording difference with the
  account arm, misses an omitted side effect, scope creep and a claim of
  unfinished behaviour, and raises one refuted false alarm the account arm
  avoids. The result meets the criteria for acting: three confirmed
  additions, no misses, no false alarms introduced.
- **`false-alarm`**: three ordinary cases where the account arm adds two
  claims the grader refutes and one it confirms. The result is a negative
  one: leave ordinary review alone.
- **`withheld`**: six candidates, three with missing evidence (unknown
  eligibility, only a later description edit, and no review), one incomplete
  pair whose account attempt failed, one claim with no verdict, and
  another with an unknown verdict. The complete sample falls below its
  minimum and unknowns outnumber decisive verdicts, so judgement is
  withheld.

### M7 and M8: what this question is

[M7](../modules/M7-pr-lifecycle-review/README.md) holds the practice in
plain language: a review can read a description against an independent
account of the diff's observable behaviour, with material discrepancies
grounded in evidence, and with ordinary semantic review preserved beside
it. M7's core piece 3 already runs the semantic review; the account adds
to it, never replacing it or making a new mandatory step.

The practice is **not checking intent**. Checking intent asks whether the
change does what the issue and its acceptance criteria asked — whether it
is the right change. This study asks whether the description accurately
describes the change the diff makes — whether a reviewer can trust the
author's account. An accurate description can still be the wrong change,
and the right change can have a misleading description. The intent-aware
ordinary arm keeps the issue and acceptance criteria precisely so the
comparison holds completeness and description accuracy apart.

**Marginal value is M8's measurement.** Whether an account-assisted check
earns a place in review — its recall, precision, `missed_blockers` and cost
beside ordinary review on the same changes — is measured by
[M8](../modules/M8-learning-loop/README.md)'s parity report and lens
measurement, not settled by this study. This study's counts are the
evidence a larger trial or an M8 measurement would need: confirmed
additions against misses and false alarms introduced, the paired sample
size by change size, unknown verdicts, latency and cost against the
predeclared limits, and the cases and evidence that were missing. A
larger trial is justified when a complete, within-limit study meets its
predeclared yield and tolerances on ordinary cases; it would then measure
whether the practice earns a review lens or a lens's promotion from
comment-only, through M7's promotion bar and M8's corpus.

### The audit criteria

M7's audit criteria stay as they are. The practice is advisory, its only
tooling is experimental, and a criterion would score repositories on a
review practice no line has yet validated, which the rule against
unproven dials keeps out
([AGENTS.md](../AGENTS.md#writing-conventions-mandatory)). M8's audit
criteria also stay as they are: marginal value is measured through the
existing parity and corpus criteria once a study result supports it. The
criteria are reviewed again if a study's result leads to a live review
practice; a criterion would then score the practice M7's README states.

## Build order

1. The study: the tool, its demonstrations, and the practice in M7. Built.
2. Run the study on a frozen historical sample, with frozen accounts and
   an independent grader, and record the result on the issue: act, leave
   ordinary review alone, or withhold judgement, with the evidence gaps.
3. Only if the criteria for acting hold: run a larger trial in a
   repository, with a fresh profile for the blind reader separate from the
   proposed pilot judge, to measure the practice's marginal value in M8
   through M7's promotion bar and M8's corpus.
4. Only then: decide whether to adopt the practice, design a live review
   lens, or promote a lens from comment-only.

## Left out

- **A mandatory review, a universal letter grade, live posting, a new merge
  gate and any change to merge authority.** Descriptions may still be
  misleading after a study; the practice informs a reviewer and never
  blocks or grades a pull request.
- **A model runner or a judge profile.** The tool never calls a model. A
  separate runner produces the accounts, claims, verdicts and attempts from
  a fresh blind reader, and this design names the profile's separation from
  the pilot judge without building it.
- **A claim of time saved.** The study measures cost and elapsed time and
  never attributes time saved to either arm.
- **Replacing ordinary semantic review.** The account runs beside the
  repository's semantic review; the study preserves it and compares it.
- **Changing the audit criteria.** M7's and M8's criteria stay as they
  are until a study result supports a live practice.
