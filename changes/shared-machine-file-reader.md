---
release:
  harness: minor
---

The machine file is read by one shared reader that skills and tools load without the dispatcher.

### Changed

- `jig budget`, the `do-item` start rules and Linear credential command, the `audit` skill's machine-layer check and the procedure grants read the machine file (`~/.jig/dispatch.yaml`) through a shared reader (`plugin/shared/machine-file/`). It reads accounts, provider accounts, credential settings, worker roles, served people and repositories, and leaves every key it does not read alone, so a file that also carries the dispatcher's keys reads without error.
- The `audit` skill checks the shared settings in `dispatch.yaml`. The dispatcher continues to report invalid dispatcher-only settings, unknown top-level keys and problems in `dispatch.local.yaml`.
- The shared reader refuses an unsupported `runtime` value and a `process.path` that is not a list of absolute directories, as the dispatcher does.
- The `audit` skill reports a `dispatch.local.yaml` that sets worker roles as unchecked, since only the base file's brief profiles are read.
- A cancelled process run is forcibly ended a short while after the polite request to stop even if a descendant keeps an output pipe open.
- A credential command that is cancelled never yields a value, even when it prints one and exits 0 after the cancellation. Jig uses captured output from the cancelled command to mask secrets in later logs.
