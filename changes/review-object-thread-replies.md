---
release: patch
---

### Fixed

- With `review.reviewer_evidence: review_object` (CodeRabbit), a reply the
  reviewer posted in a review thread no longer counts as a review of the head.
  The forge records such a reply as a review with no body, so the drive could
  report `CONVERGED` on a head whose check run read `Review did not complete`
  (it now reports `REVIEWER_FAILED`), or miss a review of an older commit
  submitted after the head's run completed (it now reports `STALE_REVIEW`).
  **Consumer action:** none.
