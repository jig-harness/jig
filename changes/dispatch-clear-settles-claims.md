---
release: patch
---

### Fixed

- `jig dispatch clear` now settles this host's own shared claim of the launch
  it clears: a drive's launch claim or a follow-up's marker is withdrawn when
  the launch never started and ended as died otherwise. Before, the claim
  stayed open after the record was removed, so `jig ask` still named it as the
  drive's holder and `jig send … rearm` refused until a later `--apply` tick
  ended it, or for good when no tick read that pull request. A record that
  does not read is settled from its row's repository, stage and pull request.
  A claim it cannot settle, a trusted one that does not read included, is
  named, and the command exits `4`; this host's next `--apply` tick that
  reads the pull request ends an open one that reads and names this host,
  and any other is a person's to settle. A drive that never started stays as
  a cancelled record, so a claim the forge refused to withdraw, or listed
  late, ends as never executed and spends none of its recovery allowance.
