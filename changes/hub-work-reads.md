---
release:
  hub: minor
---

### Added

- A viewer can follow the work of the running Hub before any host has joined.
  `jig hub work list` shows one page of the issues and pull requests that are
  open or have an open attempt, in the repositories the viewer may see.
  `jig hub work show <workId>` shows any one issue or pull request there, also
  a closed one. Both say whether the work is offered, running, on hold,
  stopped or ended, and why. An item outside the viewer's grant answers exactly as one
  that does not exist.
