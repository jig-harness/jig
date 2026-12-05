---
release: patch
---

### Security

- A provider account's `credential_command` now runs in the home directory, never in the directory the launch's wrapper started in, with only the absolute entries of its `PATH`, and its program is resolved to an absolute path before it starts. A command named by a relative path (`./op`, `bin/op`) is refused when the machine file loads, so a program planted in a checkout can no longer run with the variables `credential_env` hands the command. **Consumer action:** required at machine. A machine file whose `credential_command` starts with a relative path must name the program bare (found on `PATH`) or by its absolute path. **Detect:** `text:credential_command: [./`.
