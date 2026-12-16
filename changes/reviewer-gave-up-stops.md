---
release: patch
---

### Fixed

- A drive whose reviewer's check ends neutral and says it will not retry
  (in its title or its summary) now stops on its first read (from the forge
  or the hub's copy) as `REVIEWER_FAILED` (exit `7`), instead of polling.
  The dispatcher raises the need at that first stop, rather than re-arming
  the same head up to
  `dispatch.reviewer_failures_before_escalation` times. Its notice says to
  re-run the reviewer's check or push a new commit.
- The need for a drive stopped by the reviewer's skip (`REVIEW_SKIPPED`,
  exit `22`) or failed check (`REVIEWER_FAILED`, exit `7`) no longer offers
  `Re-arm the drive`, which would stop the same way on the same head. It
  offers `Investigate` and hold instead, and names what a re-arm needs
  first: a re-run of the reviewer's check (GitHub's rerequest action) or a
  new commit, then the manual re-arm (`/jig:drive-pr` in the driving
  workspace) once that review appears or the head changes.
