---
release:
  harness: minor
---

### Added

- `jig limits claude` reads the five-hour and weekly windows for a Claude subscription supplied through `CLAUDE_CODE_OAUTH_TOKEN`, without starting an agent. If the sign-in can't read usage, the command reports `unknown`.
- `jig limits` includes a `windows` array with the percentage used and reset time for each reported window, alongside the existing state and reset fields.
