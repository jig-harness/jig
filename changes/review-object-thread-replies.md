---
release: patch
---

### Fixed

- With `review.reviewer_evidence: review_object` (CodeRabbit), a reply the
  reviewer posted in a review thread no longer counts as a review of the head.
  The forge records such a reply as a review with no body, so the drive could
  converge on a head whose check run read `Review did not complete`, or miss
  that the run was stale.
