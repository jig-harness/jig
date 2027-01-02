---
release:
  harness: minor
  hub: minor
---

### Added

- Fleet Health shows how much of each account's budget is left, when its
  windows reset and what share is reserved. Usage the provider does not
  report stays unknown. The Health tab marks visible work waiting on a
  provider limit.
- To name a runner's account, set `account: { name, provider, shared }`
  in its dispatcher configuration. Give the same public name and provider
  to a shared account on each host or Hub and set `shared: true`. The
  dispatcher keeps the account credentials and provider identity locally.
