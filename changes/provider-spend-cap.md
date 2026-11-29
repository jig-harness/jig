---
release: minor
---

### Added

- A pay-per-token provider account's daily spend cap is enforced at
  admission: a launch starts only while the day's spend (in the cap's time
  zone) leaves room for its reservation, the per-run ceiling or else the mean
  cost of the account's last 20 passes or a tenth of the cap, and a launch
  the cap does not cover waits as rate-limited until midnight, its item's
  reason naming both amounts. Every pass on a provider account is costed when
  it ends, from the cost the provider reported, else the model's configured
  price, else counted at its reservation, and has its row in the cost ledger
  under `model-provider:<provider>` and its stage. Provider accounts stay
  behind the admission hold until their endpoint routing, redaction and
  transcript handling land; the cap then needs no further change
  ([the spend cap](../plugin/CONFIGURATION.md#the-spend-cap-a-passs-cost-and-a-providers-refusal)).
  **Consumer action:** none.
- `jig budget` reports each provider account's day against its daily cap,
  with its passes, unknown and estimated costs, passes over the per-run
  ceiling and costliest stages (`providerAccounts` in `--json`).
  **Consumer action:** none.

### Changed

- A provider's refusal parks its account by class instead of as an unknown
  usage-limit wall: a 429 waits until the reset it names, however far out up
  to 8 days (else a minute doubling with each repeat on a pay-per-token key,
  `wall_backoff` on a flat-rate plan), and the launch is retried without a
  person, a drive's Claude Code pass sleeping
  through it; a 402, or a 429 saying the credit is spent, parks the account
  until the next day with one host need; a 401 holds it with its sign-in need.
  A flat-rate account's window refusal is its wall until the named reset, and
  reads no spend cap. A subscription account's walls read as before.
  **Consumer action:** none.
