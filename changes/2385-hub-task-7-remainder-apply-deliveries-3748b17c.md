---
release: minor
---

### Added

- The hub applies GitHub and Linear deliveries to its retained copy, checks active pull requests every ten minutes, and runs an hourly reconciliation sweep. Enrolled hosts can request the copy and its last confirmation time. Concurrent stale reads of the same target share one refresh.
  **Consumer action:** advised at machine. To enable Linear reconciliation on a hub that receives Linear webhooks, configure its application's read-only OAuth access token in `webhooks.linear.token_file`. [Hub setup](../plugin/hub/README.md#the-linear-application).
