---
release: minor
---

A drive that marks a draft Ready now waits for the reviewers that skip drafts before it reports convergence.

### Changed

- `/jig:drive-pr` on a Ready pull request, including one it just marked Ready, waits until each reviewer named in `review.draft_skipping_reviewers` has run on the head since the last Ready mark, works what they post like any other round's findings, and only then exits `0` as converged. `DRIVE_PR_READY_REVIEW_WAIT` bounds the wait per head (default 1800 seconds; `0` stops on the first reviewer that has not reported). When it is spent the drive exits `4` (`READY_REVIEWERS_PENDING`), and a later re-arm waits again. A named reviewer that answers with a paused or skipped run ends the drive at once, also with exit `4` (`READY_REVIEWER_DECLINED`), so name only a reviewer that runs on every Ready head.

### Fixed

- A drive that marked a draft Ready no longer reports convergence before the reviewers named in `review.draft_skipping_reviewers` have looked at the head, and no longer asks you to run it again for their findings.
- A named reviewer's review-body summary-only findings are read beside the configured reviewer's (for a reviewer whose built-in profile names a review-body format, today `coderabbitai`), and findings posted between the converged gate and the readiness check are read by gating once more (at most once per head).
- A drive whose base-branch policy cannot be read no longer takes the reviewer list from the pull request's own checkout or an overlay: it uses the trusted list it last read for that pull request (kept across a failed policy refresh), else its user or environment configuration, and fails closed (exit `1`) when no trusted list names the reviewers.
- A standalone status gate, summary enumeration and merge-ready announcement resolve the pull request's base-branch policy commit themselves, so `review.draft_skipping_reviewers` is read from the base branch in each rather than failing closed on a missing driver variable; the drive's summary enumeration also reads a named draft-skipping reviewer's review-body findings before its fast path reports none.
