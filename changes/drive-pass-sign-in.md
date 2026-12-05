---
release: patch
---

### Fixed

- A drive pass whose account's sign-in is refused as it starts (an expired
  or revoked Claude Code login) no longer reads as a failure of the pull
  request. A
  conflict-resolution, CI-repair, CI-diagnosis or backlog-verification pass
  refused this way is not charged to its repair budget and no longer stops
  the drive as a manual conflict repair or CI stop; like a review pass that
  meets it, the drive stops with `QUOTA_PARKED`, its park naming the refused
  sign-in. Another account may re-arm it at once, and the same account once
  it is signed in again, without `--window-reopened`; this holds as well for
  a park on a provider account's refused credential. `drives.ts --doctor`
  reports the park as a refused sign-in, and the dispatcher, reading that
  park, raises its one sign-in need for the account beside the wall.
