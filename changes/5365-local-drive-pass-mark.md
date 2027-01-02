---
release:
  harness: patch
---

### Fixed

- A round that a local drive starts (`drive-local`, `round-task`) is now known
  to the guard as a drive pass, with the same limits as every other pass.
  Before, the guard treated it as an ordinary session. If the guard cannot be
  set up, the round starts no agent and the loop parks with the reason.
  Sessions you start by hand, also in the same folder, are unchanged.
  **Consumer action:** none.
