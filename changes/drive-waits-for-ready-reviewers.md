---
release: minor
---

A drive that marks a draft Ready now waits for the reviewers that skip drafts before it reports convergence.

### Changed

- `/jig:drive-pr` on a Ready pull request, including one it just marked Ready, waits until each reviewer named in `review.draft_skipping_reviewers` has run on the head since the last Ready mark, works what they post like any other round's findings, and only then exits `0` as converged. The wait is bounded per head by `DRIVE_PR_READY_REVIEW_WAIT` (default 1800 seconds; `0` stops on the first reviewer that has not reported); when it is spent the drive exits `4` (`READY_REVIEWERS_PENDING`) and a later re-arm waits again. The stderr note telling you to re-run the drive is gone. Name only a reviewer that really runs on every Ready head: one that skips or pauses keeps the drive from converging. A drive that cannot read the base branch's policy uses the list in its own configuration.
