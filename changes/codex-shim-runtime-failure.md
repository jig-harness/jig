---
release:
  plugin: patch
---

### Fixed

- Under Codex, a turn-budget guard that fails while it runs is no longer reported as one that cannot be imported, and it is no longer run a second time with its input already read, a run that refused the tool call inside a drive pass. The shim now names the failure and exits 1, as the guard does when it fails as a command. Inside a drive pass the shim refuses the tool call (exit 2) whenever the guard is missing, does not load or crashes, because the guard could not check the call. **Consumer action:** none.
