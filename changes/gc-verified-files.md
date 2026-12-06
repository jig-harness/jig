---
release: minor
---

### Added

- Worktree garbage collection can [verify the contents of individual ignored files](../plugin/gc/README.md#content-verifiers) before considering them regenerable. A verifier must resolve beneath an installation root the machine trusts, and inside no Git checkout, of this repository or any other. Reports show the check's outcome, and every worktree the declaration covers is preserved rather than removed until a removal can exclude writers, since a covered file landing after the last check, or appearing at a path absent then, would be lost.
