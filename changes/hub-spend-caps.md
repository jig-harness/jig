### Added

- The Hub can hold a metered account to a daily spend cap across all of its
  hosts. `spendCaps` in the Hub configuration names the account, its daily
  amount, the ceiling of one run and what each model costs; `"metered": true` on
  a runner keeps it from starting until the Hub has a cap for its account. When
  the day has no room for one more run, new launches wait, runs under way finish,
  and Work names the spend cap as the reason. Nothing changes without the
  setting ([packages/hub/README.md](../packages/hub/README.md#spend-caps-for-metered-accounts)).

### Fixed

- A dispatcher now sees how long the Hub asks it to wait after a refusal. The
  Hub sent the time where the dispatcher did not look.
