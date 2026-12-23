# Post-merge outcomes study

A change can pass every check, merge, and then be reverted or repaired in the
weeks after. Figures taken before the merge only see what a reviewer or a
collector noticed; a defect no reviewer raised is invisible to them. This
study measures how often a merged change is reverted or repaired afterwards,
in a declared follow-up window, and compares candidate rates within one
repository and one size band.

It is **experimental and read-only**. It reads local files and the local git
history only: it writes nothing, calls nothing, starts nothing and changes no
policy. It ships with no release and is no maturity requirement. The practice
it serves is [M11's section on what happens after the merge](../../modules/M11-process-observability/README.md#what-happens-after-the-merge).

## Usage

```sh
# An observation of this repository's own git history.
bun tools/post-merge-outcomes/study.ts --repo . --until 2026-12-01T00:00:00Z

# The same, with optional attributes and a declared protocol.
bun tools/post-merge-outcomes/study.ts --repo . --attributes evidence.json \
  --protocol protocol.json --json

# The same, over one branch and a range of instants.
bun tools/post-merge-outcomes/study.ts --repo . --branch main \
  --since 2026-10-01T00:00:00Z --until 2026-12-01T00:00:00Z

# A demonstration on synthetic history.
bun tools/post-merge-outcomes/study.ts --scenario candidate-repair

# State precision after a person grades the audit sheet.
bun tools/post-merge-outcomes/study.ts --repo . --grades grades.json
```

Scenarios: `stated-revert`, `stated-repair`, `candidate-repair`,
`overlap-under`, `planned-follow-up`, `mechanical-regeneration`,
`open-window`, `missing-attribute`, `mapping-squash`, `mapping-merge`,
`mapping-rebase`, `audit`. A demonstration says so in its first line.

| Option | Default | What it sets |
| --- | --- | --- |
| `--repo <dir>` | | Read this local git repository's history |
| `--scenario <name>` | | A demonstration on synthetic history |
| `--branch <name>` | `main`, else `master`, else `HEAD` | The default or declared integration branch |
| `--until <instant>` | now | The cut where evidence ends |
| `--since <instant>` | | Leave out changes merged before this instant |
| `--attributes <file>` | | `post-merge-outcomes-evidence/v1` JSON |
| `--grades <file>` | | JSON object, row id to `true` (real defect) or `false` |
| `--protocol <file>` | `DEFAULT_PROTOCOL` | Replace the default protocol as a whole |
| `--repository <name>` | the repository directory's name | The label the report prints |
| `--json` | | Print the study as JSON |

It exits 0 with the report and 2 for a usage error, a file it cannot read,
or evidence, grades, a protocol or a repository it cannot use.

## The protocol

Every threshold is declared before anything is scored. `DEFAULT_PROTOCOL` in
[protocol.ts](protocol.ts) holds them; `--protocol` replaces it as a whole
(every field, no other). The report prints the values and a short SHA-256
digest of them, so a threshold edited after a result shows.

| Setting | Default | Meaning |
| --- | --- | --- |
| follow-up window, second reading | 28, 14 days | A change whose window has not closed at the cut is open, not clean; the second reading judges the same changes over the shorter window |
| candidate repair | 3 lines, 50% of the later change, within 28 days | A later repair-type change must touch at least this many of the base change's lines, at least this share of its own changed lines, and merge within this many days of the base |
| repair types | `fix` | The Conventional Commit type that makes a later change a repair; a title or label fallback (`^fix\b`, `\brepair\b`, labels `bug`, `fix`) is declared too and reported apart, never mixed into the same count |
| mechanical | types `release`, `deps`; titles matching regeneration, `chore(release)`, `chore(deps)` or a dependency update | A later mechanical change is left out of tracing and repairs |
| left-out paths | lock files, `dist/**`, `vendor/**` | Paths the repository declares derived, generated, vendored or lock files; `.gitattributes` entries marked `linguist-generated` or `linguist-vendored` are added to these |
| size bands | small up to 10 lines, medium up to 100, large above | Added and removed non-whitespace lines of the change, after left-out paths and whitespace-only edits |
| audit sheet | seed 1, 5 flagged, 5 loosely flagged, 5 unflagged controls | The seeded sample printed from the three hidden groups |

Editing any value changes the printed digest.

## What it reads

**Local git history.** One branch is read along its first-parent history.
Each merged unit is mapped to its pull request from the branch history alone:

- **squash merge**: one commit carrying a trailing `(#N)`;
- **merge commit**: a commit with two or more parents, named by
  `Merge pull request #N` when it says so;
- **rebase merge**: consecutive single-parent commits sharing one `(#N)`.

A direct commit with no pull request number is its own unit keyed by its
commit prefix. A merge unit's edits are its diff against its first parent; a
rebase unit's edits are its commits composed into one net change. A pure
rename has no line changes and is no revision. A stated revert is read from
`This reverts commit <sha>` in the message; a stated repair trailer, when a
repository adopts one, is read from `Repairs: <change>`.

**Optional evidence file.** `post-merge-outcomes-evidence/v1` supplies what
git history does not carry, keyed by change id:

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
      "plannedFollowUp": "pr#31",
      "reverts": "pr#7",
      "mechanical": false
    }
  }
}
```

Every field is optional; a field left out is **unknown**. `reviewRounds: 0`
and `reviewConverged: false` are collected values and are never unknown.

## What it reports

- **Outcomes, kept apart**: *stated revert*, *stated repair*,
  *candidate repair* from the declared commit type, *candidate repair* from
  the title or label fallback, *planned follow-up* (expected work, never a
  repair) and *any later revision* (the share of a change's lines another
  change touched). Mechanical later changes and derived, generated, vendored
  or lock paths are left out, as are whitespace-only changes and renames.
- **Rates with denominators, bounds and coverage.** Each rate is a count
  over its denominator across one repository and one size band. Open and
  unknown work sits in both bounds; coverage is the share of changes whose
  outcome was known (a closed window with collected lines for line-based
  outcomes). A missing attribute is unknown, never zero.
- **Candidate rates are unadjudicated.** A candidate repair is a lead to
  check, not a verdict; the report labels candidate rates unadjudicated.
- **Like-for-like attributes.** When the evidence file supplies them,
  kind of work, review rounds, review convergence, required checks, model,
  account and merger are compared within one size band, with missing values
  in an `unknown` group.
- **A seeded audit sheet.** A deterministic sample of flagged, loosely
  flagged and unflagged control rows, with the group each row belongs to
  hidden, so a person can grade rows without knowing whether the thresholds
  flagged them. With `--grades`, the report states the flagged group's
  precision and how many flagged rows are ungraded.

## What it cannot see

- **History only.** A pull request is mapped from commit shape and message;
  a forge's own metadata, a moved branch or a rewritten commit is not read.
- **A renamed file is a new path.** A pure rename is no revision; a rename
  with line changes counts at its new path, and a pure rename is not traced
  back to the old path.
- **Commit messages and optional evidence only.** A stated repair, a planned
  follow-up or a missing attribute is only known when the evidence file
  supplies it, and an unmatched statement is counted as ordinary work.
- **It judges with what is known at the cut.** Open windows are kept open,
  never read as clean.

## Layout

| File | Role |
| --- | --- |
| `model.ts`, `paths.ts` | The change, its history, line identity and path patterns |
| `protocol.ts` | The declared thresholds and their digest |
| `evidence.ts` | The optional evidence file and its boundary check |
| `git-history.ts` | Local first-parent history, merge mappings and line diffs |
| `analysis.ts` | Outcomes, line tracing, size bands, bounds and attributes |
| `audit.ts` | The seeded audit sheet and precision once rows are graded |
| `report.ts`, `study.ts` | The text report and the command |
| `scenarios.ts` | The demonstrations and the small builder the tests reuse |

The tests sit beside the files and run from the repository root with
`bun test tools/post-merge-outcomes`, on synthetic histories and scratch
repositories only.

## Why the audit criteria stay as they are

The audit scores observable facts about a repository: a file exists, a job
runs, a hook is configured. This study is an experiment with no collector
and no result from a real line yet, so there is nothing a repository could
show. The practice text asks for nothing new that an adopter's repository
would hold: the existing M11 criteria already cover the measured process
events and their validation, and no criterion waits until a real line has
been studied and a collector writes the evidence.
