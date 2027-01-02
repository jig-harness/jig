---
release:
  hub: patch
---

### Changed

- Updated user-facing copy across the dashboard, installed app manifest,
  offline page, sign-in and passkey prompts, Web Push notifications, Slack
  replies, and browser error responses to follow
  [ADR-0037](../docs/adr/ADR-0037-users-read-jig-the-hub-and-machine.md):
  users read **Jig** (or lower-case **the hub** only in operator-facing text)
  and **machine** in place of Relay, Hub, host, dispatcher, runner, front,
  station, and factory-line wording. All stored keys, installed app identity,
  passkey relying party binding, routes, and wire contract values remain
  unchanged, guarded by compatibility and naming tests.
  **Consumer action:** none.
