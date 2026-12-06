---
release: minor
---

### Added

- Worktree garbage collection can [verify the contents of individual ignored files](../plugin/gc/README.md#content-verifiers) before considering them regenerable. A verifier must resolve beneath an installation root the machine owns and nothing else can write; the verifier file itself must also be owned by the machine's account, writable by neither group nor others, and free of other hard links, so a checkout cannot change it through a hard link; a verifier with a Git checkout marker in an ancestor is refused, though a worktree reaching an external Git directory carries no marker, so the installation root's own protection is what makes it trustworthy. Reports show the check's outcome, and every worktree the declaration covers is preserved rather than removed until a removal can exclude writers, since a covered file landing after the last check, or appearing at a path absent then, would be lost.
