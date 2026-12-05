---
release: minor
---

### Added

- On the dispatcher host, `jig ask 'account@host#name'` shows the latest credential need. Send `retest` or `clear` to that address to queue a local credential check or remove the need and its credential wall.

### Fixed

- A failing vault command raises a command-specific need. Vault rate limits back off before asking a person. The dispatcher rechecks standing needs without making a model request and clears command failures when the vault recovers. A provider's own refusal remains visible until a successful launch or a person's clear request.
