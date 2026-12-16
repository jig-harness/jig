# Blind reading study

A pull request description is how a reviewer learns what a change intends.
When the description omits a side effect, claims more than the diff does, or
calls unfinished work done, a reviewer that reads it first tends to review
what it says rather than what the diff does. An intent-aware reviewer that
also sees the issue and its acceptance criteria is better at checking
completeness, but those same inputs can lead it to repeat an inaccurate
account. This tool prepares a [blind reading](../../GLOSSARY.md#blind-reading)
of the diff — the diff and bounded code context alone — freezes it before a
comparison sees the description, and grades the claims a review raised with
and without that account. It asks whether the independent account catches
misleading descriptions, before anyone adds it to review.

It is **experimental and read-only**. It reads local files and writes
nothing, calls nothing outside the machine, and changes no review, merge
gate, posting or merge authority. Ordinary semantic review is preserved.
It ships with no release and is no maturity requirement. Its study protocol
(decision owner, sample, criteria for acting or withholding judgement) is the
[blind reading study design](../../design/blind-reading-study.md); the practice
it serves is
[M7's description check](../../modules/M7-pr-lifecycle-review/README.md#checking-a-description-against-the-diff-a-study),
and marginal value is [M8](../../modules/M8-learning-loop/README.md)'s
measurement. It checks whether a description matches the diff; it does not
check [intent](../../GLOSSARY.md#checking-intent).

## Usage

```sh
# Prepare the frozen sample's blind packets for a blind reader, as JSON.
bun tools/blind-reading/study.ts --cases cases.jsonl --packets

# Print each case's two review inputs, ordinary and account-assisted.
bun tools/blind-reading/study.ts \
  --cases cases.jsonl --accounts accounts.jsonl --review-views

# Print the unlabeled shuffled grading packet for an independent grader.
bun tools/blind-reading/study.ts \
  --cases cases.jsonl --accounts accounts.jsonl --claims claims.jsonl \
  --grading-packet

# A demonstration on synthetic cases: caught, false-alarm or withheld.
bun tools/blind-reading/study.ts --scenario caught

# An observation from files, as JSON.
bun tools/blind-reading/study.ts \
  --cases cases.jsonl --accounts accounts.jsonl --claims claims.jsonl \
  --verdicts verdicts.jsonl --attempts attempts.jsonl --limits limits.json \
  --json
```

A study has three local steps. The tool prepares each step's input and grades
the results; people or separate runners do the reading, reviewing and
judging:

1. A person freezes the sample into `cases.jsonl`, runs `--packets`, gives
   each packet to a fresh blind reader, and records its account in
   `accounts.jsonl` with the packet's `id` and a `frozenAt` instant.
2. Run `--review-views`, give each case's `ordinary` input to the semantic
   review and its `account` input to the same review, and have a separate
   comparison record their claims in `claims.jsonl`, after the account is
   frozen.
3. An independent grader reads the shuffled grading packet the tool prints
   with `--grading-packet`, which carries each case's matched description,
   beside the sample's blind packets from `--packets`, which carry each
   case's diff and bounded code context. The tool shuffles the claims, strips
   arm and known-example labels, and maps verdicts back to the arms only
   after grading.

The tool never calls a model. Any usage error prints the full option list.

| Option                | Default | What it sets                                                                                                                               |
| --------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `--cases <file>`      |         | The frozen historical candidates, one JSON object per line                                                                                 |
| `--accounts <file>`   |         | The frozen independent accounts, one JSON object per line                                                                                  |
| `--claims <file>`     |         | The comparison's claims, one JSON object per line                                                                                          |
| `--verdicts <file>`   |         | The independent grader's verdicts, one JSON object per line                                                                                |
| `--attempts <file>`   |         | Each run's attempt, one JSON object per line; the first per case and stage settles completeness, and every attempt counts cost and latency |
| `--limits <file>`     |         | The predeclared limits, as one JSON object                                                                                                 |
| `--packets`           |         | Print the frozen sample's blind packets and exit                                                                                           |
| `--review-views`      |         | Print each case's ordinary and account review inputs and exit                                                                              |
| `--grading-packet`    |         | Print the unlabeled shuffled grading packet and exit                                                                                       |
| `--scenario <name>`   |         | A demonstration instead of files: `caught`, `false-alarm` or `withheld`                                                                    |
| `--context-lines <n>` | 10      | Context lines added on each side of a hunk, within the byte budget                                                                         |
| `--context-bytes <n>` | 40000   | The most bytes of code context a packet may carry                                                                                          |
| `--seed <n>`          | 1       | The grading packet's shuffle seed                                                                                                          |
| `--json`              |         | Print the study as JSON                                                                                                                    |

It exits 0 with the report or packets, and 2 for a usage error or a file it
cannot read.

### Inputs

- **Cases.** `cases.jsonl` holds one candidate per line: `repo`, `number`,
  `head`, `base`, `mergedAt`, `closedAt`, `delegatedMerge` (a boolean when
  eligibility is known), `diff`, `descriptions` (`head`, `at`, `text`),
  `reviews` (`head`, `at`, `body`), `context` (`path`, `text`), `issue`
  (`text`, `acceptanceCriteria`) and optional `known`. A description
  version is matched to the case's head and time; a later version is reported
  and never substituted. Title, commit messages, check results and other
  fields a case may carry never enter the blind packet.
- **Accounts.** Each account names `case`, `packet` (the blind packet's `id`),
  `frozenAt` and `text`.
- **Claims.** Each claim names `case`, `arm` (`ordinary` or `account`),
  `class` (`accurate-summary`, `harmless-wording`, `omitted-side-effect`,
  `scope-creep` or `claimed-unfinished`), `claim`, `evidence` (`path:line`
  in the diff or bounded context, or `path:-line` for an old-side line of the
  diff, such as a removed one) and `comparedAt`. A material class
  (`omitted-side-effect`, `scope-creep`, `claimed-unfinished`) needs
  grounded evidence.
- **Verdicts.** Each verdict names the grading entry's `id`, its `verdict`
  (`confirmed`, `refuted` or `unknown`) and supporting `evidence`. A missing
  or repeated verdict becomes unknown.
- **Attempts.** Each attempt names `case` (or `*` for the shared grader
  packet), `stage` (`blind`, `ordinary`, `account`, `compare` or `grade`),
  `status` (`complete` or `failed`), `latencyMs` and `cost`. Failed attempts
  and retries count toward elapsed time and cost.
- **Limits.** `minCompleteSample` (ordinary cases only), `maxCost`, `maxLatencyMs`,
  `tolerableFalseAlarms`, `tolerableValidLost` and
  `minConfirmedAdditions`, fixed before scoring.

## What it reports

- **Sample** first: candidates, matched cases, missing evidence, eligibility
  known or unknown, and the number of cases whose description was edited
  later.
- **Blind reader input**: packets built, the context bounds, paths whose
  context was absent or truncated, and the excluded fields.
- **Grading**: shuffled claims without arm labels, the seed, missing and
  duplicate verdicts, and verdict counts; the JSON report keeps each verdict
  with its supporting evidence.
- **Complete cases**: the paired sample, incomplete pairs excluded from the
  counts and why, and the sample size by change size.
- **Cost and latency**: every attempt, failed attempts and retries included,
  the grading time, and each against the predeclared limits.
- **Paired counts** for ordinary cases and separately for known examples:
  confirmed additions, misses (valid findings lost), false alarms
  introduced and avoided, retained, unknowns, and each class per arm. The
  outcome reads additions, misses and introduced false alarms over the
  material classes only.
- **Outcome**: act (which supports a larger trial, never a live gate), leave
  ordinary review alone (a negative result, recorded as one), or withhold
  judgement, with the reasons.
- **What this cannot claim**, last.

A demonstration says so in its first lines; only an observation says
anything about real work.

## Layout

| File           | Role                                                                                 |
| -------------- | ------------------------------------------------------------------------------------ |
| `diff.ts`      | Parses the unified diff into changed files, hunks and size                           |
| `cases.ts`     | Freezes the sample and matches description versions and reviews to the head and time |
| `packet.ts`    | Builds the whitelisted blind packet, its digest and the review arm views             |
| `accounts.ts`  | Freezes independent accounts bound to their blind packet                             |
| `claims.ts`    | Validates the closed claim classes, evidence and arm timing                          |
| `shuffle.ts`   | Normalizes equivalent claims into an unlabeled, shuffled grading packet              |
| `grade.ts`     | Grades verdicts, maps them back to the arms, and counts against limits               |
| `report.ts`    | The text and JSON report                                                             |
| `scenarios.ts` | The synthetic demonstrations                                                         |
| `synthetic.ts` | The synthetic diff, head text and case record shared by demonstrations and tests     |
| `study.ts`     | The command                                                                          |

The tests sit beside the files (`bun test tools/blind-reading`), on
synthetic cases only (`synthetic.ts` and `test-cases.ts`).
