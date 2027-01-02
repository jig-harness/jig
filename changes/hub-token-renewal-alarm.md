---
release:
  hub: minor
---

### Added

- `renew-tokens` writes a private, non-secret status file
  (`<file>.status.json`, mode `0600`) beside each renewed GitHub token with the
  check time, current token end time, and failure reason.
- Fleet Health shows per-owner GitHub token renewal status and alerts when a
  renewal fails, a token or status file cannot be read, or a renewed token is
  within 25 minutes of expiring without renewal (detecting a dead timer at least
  20 minutes before expiry).
- When Web Push is enabled, viewers with `health.read` for an affected GitHub
  owner receive one lock-screen-safe alarm notice when renewals keep failing (35
  minutes or less left on the token) or the timer is dead,
  and one all-clear notice after recovery without restarting the Hub. Existing
  Web Push subscriptions enable "A GitHub token renewal fails or recovers" on
  the Account page; new subscriptions include it by default.
