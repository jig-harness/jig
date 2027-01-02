---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- One Linear team can feed several repositories: a team in
  `sources.linear.teamRepositories` takes `{ "default": …, "byLabel": { … } }`
  beside today's single repository ID, and an issue is offered in the
  repository that its label names. An issue whose labels name none (without a
  `default`) or several is not offered, and Work says why
  ([one Linear team for several repositories](../packages/hub/README.md#one-linear-team-for-several-repositories)).
- A person confirms each repository of such a team with
  `bind-source hub.json bind <team> <owner/repo>`. A label chooses only among
  the confirmed ones. A team with one repository keeps its settings and its
  stored binding
  ([confirming each repository](../packages/hub/README.md#confirming-each-repository-of-a-team)).
