---
release:
  hub: minor
---

### Added

- Relay Work can dispatch an issue from a bound Linear team directly to its
  repository's Hub. The Hub checks the team-to-repository binding and
  records one offer. Work reports whether the Hub confirmed the pickup label
  using its configured Linear key. An issue in Triage, started, assigned,
  closed or on hold is refused with the reason.
