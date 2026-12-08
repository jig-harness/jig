---
release: patch
---

### Fixed

- A drive and the CI passes it dispatches now count open review threads the same way. A `--bots-only` drive exports its thread scope to every pass (`$DRIVE_PR_BOTS_ONLY`), so a pass's gate no longer counts a thread the drive's own account started that the driver leaves out, and no longer stands down over it while the driver keeps redispatching CI repair until the head's budget is spent.
- A `ci-repair` or `ci-diagnose` pass that stands down because review work appeared on the head is routed to a review round once the driver's own read of the head finds that work too: the repair is not charged, the head's diagnosis stays unspent and the stand-down is not counted. A stand-down the driver's read does not confirm still counts, and the stop it reaches says the two reads disagree and names the threads the pass reported.
