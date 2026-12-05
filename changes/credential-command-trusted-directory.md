---
release: minor
---

### Security

- **Breaking:** A provider account's `credential_command` now runs in the home directory, never in the directory the launch's wrapper started in, with only absolute `PATH` entries outside that checkout, and its program is resolved to an absolute path before it starts. A command named by a relative path (`./op`, `bin/op`) is refused when the machine file loads, so a program planted in a checkout can no longer run with the variables `credential_env` hands the command. **Consumer action:** required at machine. A machine file whose `credential_command` starts with a relative path must name the program bare, found on an absolute `PATH` entry outside the checkout, or by its absolute path. Update a bare command found only through a relative `PATH` entry, and any relative file argument (such as `./vault.yaml`) to an absolute path because the command now runs from the home directory.
