---
release: minor
---

### Added

- The hub's `hello` answer counts the enrolled hosts that share each forge owner's and tracker queue's budget, and each service's, from the scopes it approved (`budget-counts-v1`); the host sends nothing about its credentials. While the hub does not answer, a host's ticks and change probes divide their share of each GitHub, Linear or Jira budget by the service's count, so the hosts that share one quota do not each spend a whole share of it.

### Changed

- Stop a host's dispatcher (`jig uninstall dispatch --machine --yes` on that host) before `jig hub revoke`: revoking does not stop it, and a revoked host is not counted among those sharing a budget. The command now says so.

### Fixed

- Dispatcher ticks reuse the authenticated GitHub login on the host for up to an hour while the credential stays the same, saving a repeated forge request.
