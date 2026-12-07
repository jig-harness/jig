---
release: minor
---

### Added

- The hub's `hello` answer counts the enrolled hosts that share each forge owner's and tracker queue's budget, and each service's, from the scopes it approved (`budget-counts-v1`); the host sends nothing about its credentials. While the hub does not answer, a host's ticks and change probes divide their share of each GitHub, Linear or Jira budget by the service's count, so falling-back hosts together spend no more than one would.

### Fixed

- Dispatcher ticks reuse the authenticated GitHub login on the host until the credential changes, saving a repeated forge request.
