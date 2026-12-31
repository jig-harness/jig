# Post-merge outcomes study

A change can pass every check, merge, and then be reverted or repaired in the
weeks after. Other delivery signals watch whether a known review finding came
back, how rework repeats across delivery runs, or whether a declared product
goal landed. This study measures the code-level question: how often a merged
change is reverted or repaired afterwards, in a declared follow-up window, and
compares candidate rates within one repository and one size band.

It is **experimental and read-only**. It reads local files and the local git
history only (Git transports and lazy fetching disabled, `--no-textconv`, `--no-ext-diff`,
requiring Git 2.45 or newer and a non-shallow checkout). A missing object
needed by the study is an error. The study writes nothing,
calls nothing, starts nothing and changes no policy. It ships with no release
and is no maturity requirement. The practice it serves is
[M11's section on what happens after the merge](../../modules/M11-process-observability/README.md#what-happens-after-the-merge).

## Usage

```sh
# An observation of this repository's own git history.
bun tools/post-merge-outcomes/study.ts --repo . --until 2026-12-01T00:00:00Z

# The same, with optional attributes and a declared protocol.
bun tools/post-merge-outcomes/study.ts --repo . --until 2026-12-01T00:00:00Z \
  --attributes evidence.json --protocol protocol.json --json

# The same, over one branch and a range of instants.
bun tools/post-merge-outcomes/study.ts --repo . --branch main \
  --since 2026-10-01T00:00:00Z --until 2026-12-01T00:00:00Z

# A demonstration on synthetic history.
bun tools/post-merge-outcomes/study.ts --scenario candidate-repair

# State precision after a person grades the audit sheet (pin the same cut).
bun tools/post-merge-outcomes/study.ts --repo . --until 2026-12-01T00:00:00Z \
  --grades grades.json
```

Scenarios: `stated-revert`, `stated-repair`, `candidate-repair`,
`overlap-under`, `planned-follow-up`, `mechanical-regeneration`,
`open-window`, `missing-attribute`, `mapping-squash`, `mapping-merge`,
`mapping-rebase`, `audit`. A demonstration says so in its first line.

| Option | Default | What it sets |
| --- | --- | --- |
| `--repo <dir>` | | Read this local git repository's history (any directory inside the checkout or bare repo) |
| `--scenario <name>` | | A demonstration on synthetic history |
| `--branch <name>` | local `origin/HEAD`, else local `main` or `master`, else the sole local branch | Verified integration branch or commit |
| `--until <instant>` | now | The cut where evidence ends |
| `--since <instant>` | | Score units whose merge completed on or after this instant |
| `--cohort <file>` | all changes within the dates | Score the landed change IDs in this file |
| `--origins-only` | off | Report missing and invalid statements without computing rates |
| `--attributes <file>` | | `post-merge-outcomes-evidence/v1` JSON (optional attributes) |
| `--grades <file>` | | `post-merge-outcomes-grades/v1` JSON bound to the audit sheet's `sheetId` and `pairId`s |
| `--protocol <file>` | `DEFAULT_PROTOCOL` | Replace the default protocol as a whole |
| `--repository <name>` | the repository root's name | The label the report prints |
| `--json` | | Print the study as JSON |

It exits 0 with the report and 2 for a usage error, a file it cannot read,
a shallow or unreadable repository, a mismatched grade sheet, or invalid
protocol, evidence or grades input.

## Checking landed repairs

Run this during the post-merge pass. Use the actual integration ref and the
start of the period you are checking.

```sh
git fetch origin
bun tools/post-merge-outcomes/study.ts --repo . --branch origin/main \
  --repository jig-harness/jig --since 2026-12-30T00:00:00Z --origins-only
```

The report counts each landed change with a `fix:` type, including a merge
or rebase group with a fix commit alongside other types. It names each
landed commit with a missing or unusable origin statement. The
study reads the whole message and shortens long titles for display. Findings
leave the report's exit status at zero.

To supply a forgotten statement, open a follow-up pull request to the same
integration branch with a `chore:` title and a tracked change, such as a
short note explaining how you found the origin. On GitHub choose **Squash
and merge**, then edit the final commit message before confirming. Keep the
`chore:` subject and the follow-up pull request number. Put the pair below
together in its own paragraph at the end of the message. Replace the sample
commit ID with the full landed fix commit ID from the report. Use one pair
per correction commit.

```text
chore: record a repair origin (#125)

Repair-Origin-For: 0123456789abcdef0123456789abcdef01234567
Repair-Origin: #123 (reproduced on the earlier base)
```

Confirm the squash, fetch the integration branch, and rerun the report.

```sh
git fetch origin
bun tools/post-merge-outcomes/study.ts --repo . --branch origin/main \
  --repository jig-harness/jig --since 2026-12-30T00:00:00Z --origins-only
```

A usable statement naming an earlier landed change takes precedence over
`unknown` and `none`. Among statements that name changes, the fix's own
`Repair-Origin:` comes first, then its historical `Repairs:` or `Repair-For:`,
then corrections in branch order. When no statement names a change, the
fix's own `unknown` or `none` comes first, then the earliest usable correction.
The report shows each disagreement and each
malformed, repeated or unresolved statement it passes over, including
corrections before `--since` or outside `--cohort`. Identical historical
repair lines count as one. A bare target of seven or more digits is a
matching commit ID first and a pull request number second. Equivalent local
numbers, links and commit IDs agree. A corrected fix keeps its identity,
landing time and line-based candidate evidence.

For a specific sample, pass `--cohort file.txt` with one full landed commit
ID per line. The study keeps the other history for tracing and follow-up
but scores only the listed units. This also works for a hand-written
squash whose subject omitted the pull request number.

## The protocol

Every threshold is declared before anything is scored. `DEFAULT_PROTOCOL` in
[protocol.ts](protocol.ts) holds them; `--protocol` replaces it as a whole
(every own field, no other, validating regex syntax for both repair and
mechanical title patterns). The report prints the values and a short SHA-256
digest of them, so a threshold edited after a result shows.

| Setting | Default | Meaning |
| --- | --- | --- |
| follow-up window, second reading | 28, 14 days | A change whose window has not closed at the cut stays open, not clean; the second reading judges the same changes over the shorter window |
| candidate repair | 3 lines, 50% of the later change, within 28 days | A later repair-type change must touch at least this many of the base change's lines, at least this share of its own changed lines, and merge within this many days of the base |
| repair types | `fix` | The repository's declared repair classification signal (Conventional Commit type here); a title or label fallback (`^fix\b`, `\brepair\b`, labels `bug`, `fix`) is declared too and reported apart, never mixed into the same count |
| mechanical | types `release`, `deps`; titles matching regeneration, `chore(release)`, `chore(deps)` or a dependency update | A later mechanical change consumes lines it deletes from tracing state without counting as a revision or repair |
| left-out paths | lock files, `dist/**`, `vendor/**` | Paths the repository declares derived, generated, vendored or lock files; snapshot `.gitattributes` entries (`linguist-generated` or `linguist-vendored`, including nested files and overrides) are resolved with `git check-attr --source` |
| size bands | small up to 10 lines, medium up to 100, large above | Substantive added and removed non-whitespace lines of the change, after left-out paths and hunk-aligned whitespace-only edits |
| audit sheet | seed 1, 5 flagged, 5 loosely flagged, 5 unflagged controls | The seeded blind sample printed from the three hidden groups |

Editing any value changes the printed digest.

## What it reads

**Local git history.** The study resolves its branch from local refs. When
several local branches exist and the integration branch cannot be inferred,
pass `--branch`. The study groups contiguous first-parent commits before
applying `--since` and `--until` and keeps each rebase unit whole:

- **squash merge**: one commit carrying a trailing `(#N)`;
- **merge commit**: a commit with two or more parents, named by
  `Merge pull request #N` when it says so; when its wrapper subject carries no
  Conventional Commit type, it inherits the unanimous type of its merged
  side-branch commits (mixed types stay unobserved);
- **rebase merge**: consecutive single-parent commits sharing one `(#N)`, using
  the unanimous Conventional Commit type across its commits (mixed types stay
  unobserved) and the exact net diff across the unit;
- **direct commit**: a single-parent (or root) commit with no pull request
  number, keyed by its commit prefix and reported apart in `mappings.direct`.

Rates cover first-parent units whose merge completed within the study dates.
The study replays every tree transition through the last unit at or before
`--until`, including transitions dated outside the cohort, to preserve line
positions and renames. Commit metadata is read separately from patch bytes
with NUL framing; lossless path identities and renames come from `--raw -z`.
A pure rename moves tracked line provenance to the new path without recording a
revision; an edited rename matches deleted lines against the old path before
moving surviving lines to the new path. Causal successors along first-parent
history stay in-window even under committer clock skew (`elapsedDays` clamped
at 0). An uncollected edit invalidates earlier line ownership for subsequent
edits. Matches observed before the gap stay valid, and known additions rebuild
ownership from that point. A stated revert is read from `This reverts commit <sha>` or
`Reverts: #N` in the commit message. A named `Repair-Origin: <change> (evidence)`
line states a repair of that change. `none` and `unknown` name no change. Jig
reads each trailer paragraph outside fenced code blocks, including paragraphs
before a later co-author line. Git's own `interpret-trailers --parse` may
only see the final block. Indent a wrapped reason to keep its lines together.
A full GitHub-style pull request link in landed history counts as named.
The study matches it to a local pull request number when its host and
repository path match the checkout's `origin` remote and the earlier
squash subject carries the number. If the origin remote is absent, points
at a different host or repository, or the squash subject omitted the
number, use the introducing commit ID.
Historical `Reverts:`, `Repairs:` and `Repair-For:` statements also accept
a target on an indented following line.

Every rate prints the shares of named, `unknown` and missing origin statements
among landed changes with a `fix:` type in the study's dates. The denominator is all
such fixes in the observation, including malformed or repeated statements
(counted separately in the coverage summary). With no fixes the shares are
undefined. The same counts and shares are in `repairOrigins` in JSON. A
statement supplied in an evidence file can support an outcome without changing
the coverage of trailers in history.

**Optional evidence file.** `post-merge-outcomes-evidence/v1` supplies optional
attributes and statements keyed by change id or full commit SHA. Each change
entry may declare at most one of `reverts`, `repairs` and `plannedFollowUp`:

```json
{
  "schema": "post-merge-outcomes-evidence/v1",
  "changes": {
    "pr#42": {
      "kindOfWork": "feature",
      "reviewRounds": 2,
      "reviewConverged": true,
      "checksState": "passing",
      "model": "a-model",
      "account": "an-account",
      "mergedBy": "person",
      "commitType": "fix",
      "labels": ["bug"],
      "repairs": "pr#12",
      "mechanical": false
    },
    "pr#43": {
      "plannedFollowUp": "pr#31"
    },
    "pr#44": {
      "reverts": "pr#7"
    }
  }
}
```

Every field is optional; a field left out is **unknown** (distinct from a
literal observed string `"unknown"`). `reviewRounds: 0` and
`reviewConverged: false` are collected values and are never unknown.

**Bound audit grades file.** `post-merge-outcomes-grades/v1` binds grades to a
specific sheet's `sheetId` and stable commit-pair keys (`pairId` =
`<baseCommit>:<laterCommit>`):

```json
{
  "schema": "post-merge-outcomes-grades/v1",
  "sheetId": "0123456789abcdef",
  "grades": {
    "<baseCommit>:<laterCommit>": true
  }
}
```

A mismatched `sheetId` or an unknown pair key (including bare ordinal keys such
as `row-01`) exits 2 instead of silently attaching grades to another pair.

## What it reports

- **Outcomes, kept apart**: *stated revert*, *stated repair*,
  *candidate repair* from the declared commit type, *candidate repair* from
  the title or label fallback, *planned follow-up* (expected work, never a
  repair) and *any later revision* (the share of a change's added lines another
  change touched, with median and coverage reported across eligible closed
  changes in each band and overall). Mechanical later changes and derived,
  generated, vendored or lock paths are left out of revisions and repairs, as
  are whitespace-only hunks and pure renames.
- **Rates with denominators, bounds and coverage.** Each rate is a count
  over its denominator across one repository and one size band, with exact
  known/total counts. A window still open at the cut stays open: an observed
  positive raises the lower bound while the open window remains outside
  coverage. Open and unknown work sits in both bounds. A missing attribute is
  unknown, never zero.
- **Candidate rates are unadjudicated.** A candidate repair is a lead to
  check, not a verdict; the report labels candidate rates unadjudicated.
- **Like-for-like attributes.** When the evidence file supplies them,
  kind of work, review rounds, review convergence, required checks, model,
  account and merger are compared within one size band, rendering both declared
  commit-type and fallback cells (including zeros) with full bounds and
  coverage.
- **A seeded blind audit sheet.** A deterministic sample of flagged, loosely
  flagged and unflagged control rows (from traceable, complete bases). Published
  rows carry only `row`, `pairId`, `baseId`, `baseCommit`, `laterId` and
  `laterCommit` — hiding both group membership and threshold features (`lines`,
  `share`, `days`, `commitType`). With `--grades`, the report verifies the
  sheet identity and states the flagged group's precision.

## What it cannot see

- **History only.** A pull request is mapped from commit shape and message;
  a forge's own metadata, a moved branch or a rewritten commit is not read.
- **Renames below Git's similarity threshold.** Pure and edited renames
  detected by `git diff-tree -M` carry line provenance across paths; a file
  rewritten beyond Git's rename threshold appears as a deletion and addition.
- **Commit messages and optional evidence.** Stated reverts (`This reverts
  commit <sha>`, `Reverts: #N`) and stated repairs (a named `Repair-Origin`
  or a historical repair line) are read from commit messages and may also be
  supplied in the evidence file; optional attributes and `plannedFollowUp` are
  known only when the evidence file supplies them. Unmatched or ambiguous
  statements are reported and counted as ordinary work.
- **It judges with what is known at the cut.** Open windows stay open, never
  read as clean.

## Layout

| File | Role |
| --- | --- |
| `model.ts`, `paths.ts` | The change, its history, line identity and path matchers |
| `protocol.ts` | The declared thresholds, validation and digest |
| `evidence.ts` | The optional evidence file and its boundary check |
| `patch-parser.ts` | Lossless Git path unquoting, hunk parsing and `--raw -z` pairing |
| `git-fields.ts`, `commit-message.ts` | Git record framing and commit-message metadata |
| `git-history.ts` | Offline first-parent history, merge mappings, snapshot attributes and unit diffs |
| `provenance.ts` | Branch-level line provenance, hunk alignment and rename transitions |
| `analysis.ts` | Outcomes, size bands, bounds, medians and attribute comparisons |
| `audit.ts` | The blind seeded audit sheet, bound grades and precision |
| `report.ts`, `study.ts` | The sanitized text report and the command |
| `scenarios.ts` | The demonstrations and the small builder the tests reuse |

The tests sit beside the files and run from the repository root with
`bun test tools/post-merge-outcomes`, on synthetic histories and scratch
repositories only.

## Why the audit criteria stay as they are

The standalone study prints the landed repair report for manual inspection.
The `repair-origin-stated` criterion and its audit score remain unchanged.
