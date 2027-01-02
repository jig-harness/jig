---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- The Hub can hold a metered account to a daily spend cap across all of its
  hosts. `spendCaps` in the Hub configuration names the account, its daily
  amount, the ceiling of one run and what each model costs. When the day has no
  room for one more run, new launches wait, runs under way finish, and Work
  names the spend cap as the reason. Nothing changes without the setting
  ([packages/hub/README.md](../packages/hub/README.md#spend-caps-for-metered-accounts)).
