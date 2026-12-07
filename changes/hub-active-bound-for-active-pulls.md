---
release: patch
---

### Fixed

- An enrolled dispatcher's repository with many idle open pull requests no longer falls back to the forge on every tick. The hub now holds only a pull request it sees as active (a `drive` label, or a drive a host reported recently) to the 10-minute bound, and serves idle ones inside the 75-minute bound without a read-through. The dispatcher judges a pull request whose comments the hub's copy does not hold by the hub's view of whether it is active, and lists those comments on the forge.
