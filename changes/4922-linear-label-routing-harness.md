---
release:
  harness: minor
---

### Added

- The dispatcher's `publisher.json` accepts the `{ "default": …, "byLabel": { … } }`
  multi-repository routing form for a Linear team matching the Hub's
  `sources.linear.teamRepositories`
  ([one Linear team for several repositories](../packages/hub/README.md#one-linear-team-for-several-repositories)).
