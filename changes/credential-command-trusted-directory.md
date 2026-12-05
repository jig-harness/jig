---
release: minor
---

### Security

- **Breaking:** A provider account's `credential_command` runs in the home directory. It accepts only absolute search directories and command targets outside the launch checkout, after resolving symlinks. **Consumer action:** required at machine. Use a bare command found on an absolute search directory outside the checkout, or an absolute command path; replace relative paths, symlinks into the checkout, and relative arguments such as `./vault.yaml`.
