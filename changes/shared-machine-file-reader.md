---
release: minor
---

The machine file is read by one shared reader that skills and tools load without the dispatcher.

### Changed

- `jig budget`, the `do-item` start rules and Linear credential command, the `audit` skill's machine-layer check and the procedure grants read the machine file (`~/.jig/dispatch.yaml`) through a shared reader (`plugin/shared/machine-file/`). It reads accounts, provider accounts, credential settings, worker roles, served people and repositories, and leaves every key it does not read alone, so a file that also carries the dispatcher's keys reads without error.
- The `audit` skill's machine-layer fact no longer reports a problem in the dispatcher's local override file (`dispatch.local.yaml`); the dispatcher still reports it.
