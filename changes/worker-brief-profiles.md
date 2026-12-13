---
release: minor
---

### Added

- Hosts can give `jig worker` extra instructions from a text file for a role or
  a group of models. A role's instructions take precedence when both match.
  When a profile applies, it sets the citation rules. Other runs keep the
  default request for `file:line` citations.
