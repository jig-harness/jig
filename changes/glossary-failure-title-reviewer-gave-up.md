---
release: patch
---

### Added

- GLOSSARY.md now defines the [failure title](../GLOSSARY.md#failure-title):
  a check-run title that says the run ended without its review, excluding a
  title that names no failure. It also defines the
  [reviewer-gave-up mark](../GLOSSARY.md#reviewer-gave-up-mark):
  `reviewer.gaveUp` in the status JSON when the reviewer's completed check run
  says it will not retry, and `reviewerGaveUp: true` on the stop event only
  when that run's conclusion is `neutral` and the drive stops with
  `REVIEWER_FAILED`. The drive-pr README and the round-gate reference link
  both terms on first use and no longer say that the dispatcher acts on the
  mark.
  **Consumer action:** none.
