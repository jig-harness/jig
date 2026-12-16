---
release: minor
---

A drive that marks a draft Ready now waits for the reviewers that skip drafts before it reports convergence.

### Changed

- `/jig:drive-pr` on a Ready pull request, including one it just marked Ready, waits until each reviewer named in `review.draft_skipping_reviewers` has run on the head since the last Ready mark, works what they post like any other round's findings, and only then exits `0` as converged. `DRIVE_PR_READY_REVIEW_WAIT` bounds the wait per head (default 1800 seconds; `0` stops on the first reviewer that has not reported). When it is spent the drive exits `4` (`READY_REVIEWERS_PENDING`), and a later re-arm waits again. A named reviewer that answers with a paused or skipped run ends the drive at once, also with exit `4` (`READY_REVIEWER_DECLINED`), so name only a reviewer that runs on every Ready head.

### Fixed

- A drive that marked a draft Ready no longer reports convergence before the reviewers named in `review.draft_skipping_reviewers` have looked at the head, and no longer asks you to run it again for their findings.
