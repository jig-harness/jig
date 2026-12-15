---
release: patch
---

### Fixed

- A shadow delegated merge now records a review summary whose findings read but
  have no disposition as a verdict that holds the merge back, not as a failed
  read; only a summary that does not read is a failed read.
- The dashboard says when the tick recording a shadow merge verdict started,
  so it does not present the tick start as the verdict's evaluation time.
- The dashboard also retains a real delegated merge refusal whose evidence
  read, rather than losing it with successful forge records.
- The configuration reference now says how a shadow treats an HTTP 401 or a
  non-rate-limited 403 from the merge App's installation, token or repository
  listing: a refusal, with GitHub's reason.
- The `dispatch-probe` record's `spend` and the change probe's glossary entry
  describe the probe's single search, which also reads served pickup
  repositories' issue updates.
