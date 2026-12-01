---
release: minor
---

### Added

- The dispatcher can grant one extra drive at the same pull request head when
  the ordinary CI re-drive is spent and the forge shows a passing run for
  the failing check. Enable it with `steward.remit: [redrive]` on the owner
  host and an unattended or wide repository autonomy ceiling. The recovery
  budget and a limit of three extra drives per repository per week apply.
