---
release:
  harness: patch
---

### Fixed

- `config-fit` and gate detection now report unreadable, unparseable, or structurally malformed GitHub Actions workflows, jobs, and steps as unchecked with sanitized error codes or parser positions rather than raw error text, keep gate suggestions unsettled when another tracked workflow cannot be read, avoid falling back to unrelated pull-request jobs while required checks remain unresolved in unread workflows, track exported shell variables separately from shell-local variables across `run` segments, preserve original quoting in command diagnostics, and report environment differences on covered CI invocations.
