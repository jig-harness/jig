---
release:
  harness: patch
---

### Added

- After a provider limit ends, a dispatcher may keep reporting its account as
  limited for a retry wait of 1 to 60 minutes so a Hub configured with `payer`
  can let a stand-in pay during that window, and reports each runner's
  configured account name for Hub payer checks
  ([packages/hub/README.md](../packages/hub/README.md#whose-accounts-may-pay)).
