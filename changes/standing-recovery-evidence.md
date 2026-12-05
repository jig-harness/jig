---
release: patch
---

### Fixed

- A coordinator records each standing-grant recovery before handing it to the
  operator, so an interruption after the send cannot cause a second retry.
- The operator matches a stale pickup or failed follow-up to its line entry
  and checks the option, recommendation and digest in the dry run. Releasing
  a stale claim resets the tracker state for a fresh pickup. Unpushed work
  stays in the earlier workspace and requires separate recovery.
- Before re-arming a drive under a standing grant, the operator checks that
  the repository's line entry has no refusal or failed reads and was read
  after the last drive ledger write. It also checks for a re-armable queue
  entry and the absence of a need for that pull request.
