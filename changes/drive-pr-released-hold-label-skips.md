---
release: patch
---

### Fixed

- `drive-pr`: after a CI hold release, a drive on a repository whose CI mirrors results on label events no longer stops with exit `4` ("no fresh exact-head required-check witness") on every run and re-arm. Each label change, including the drive's own state-label writes, adds a newer skipped run of every required check on the unchanged head, a pipeline shape that is nonconforming where a mirror should repeat the newest real result. A required check whose run succeeded after the release now stands as witnessed when newer completed skips follow it, in the final-CI proof, the verified-state check and the precondition for re-adding the hold. A held run from before the release, a run at or below the check-run watermark, a failed, cancelled or unconcluded run, and a newer queued or running run still witness nothing. **Consumer action:** none.
