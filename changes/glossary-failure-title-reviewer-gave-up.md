---
release: patch
---

### Fixed

- GLOSSARY.md now defines the [failure title](../GLOSSARY.md#failure-title):
  a check-run title that says the run ended without its review, excluding a
  title that names no failure. It also defines the
  [reviewer-gave-up mark](../GLOSSARY.md#reviewer-gave-up-mark):
  `reviewerGaveUp: true` on the stop event and `reviewer.gaveUp` in the status
  JSON when the reviewer's check run says it will not retry. The drive-pr
  README and the round-gate reference link both terms on first use.
  **Consumer action:** none.
