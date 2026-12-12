---
release: patch
---

### Fixed

- A drive on an account with `escalate_repairs` no longer skips its own
  conflict repair when no conflict re-drive could follow its stop: when the
  repository allows none (`dispatch.redrive.conflict` or the host's
  `redrive_max` is `0`), when this host already spent that allowance at the
  pull request's head, when the drive runs without its ledger
  (`DRIVE_PR_LEDGER=off`), when the only non-escalating account was set
  aside by this launch's preflight or identity check, or when the drive takes
  over a conflict re-drive whose record carried the cause. Before, such a
  conflict stopped with exit `9` and waited for a person.
- A repair re-drive no longer waits for a non-escalating account whose wall
  went unrecorded: that account reopens only when a person clears it, so the
  re-drive falls back to an escalating account as when no non-escalating
  account is eligible.
