### Added

- [M7](../modules/M7-pr-lifecycle-review/README.md#checking-a-description-against-the-diff-a-study)
  has a study-backed practice for checking a pull request description
  against a blind reading of the diff: the account is written from the
  diff and bounded code context alone before a comparison sees the
  description, material discrepancies cite evidence in the diff, known
  examples stay apart, and an independent grader evaluates shuffled
  claims without arm labels. Ordinary semantic review is preserved, and
  the practice is not checking intent. Jig adds no mandatory review or
  gate; an experimental, read-only study
  ([tools/blind-reading/](../tools/blind-reading/README.md)) prepares the
  frozen sample and blind packets, shuffles the claims and grades them,
  and its [design](../design/blind-reading-study.md) names the result
  that would justify a larger trial.
- The glossary defines a blind reading and checking intent.
