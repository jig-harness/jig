---
release: minor
---

### Added

- A repository can declare a delegated merge policy on its default branch. The dispatcher checks it and a dedicated GitHub App without protection bypass. Merge writes are closed, so a person still merges every pull request.
- The pull request lifecycle audit criteria accept a declared delegated merge policy, with a person as the default merger.
