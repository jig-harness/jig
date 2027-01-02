---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- The Hub can keep a token that a person makes for an agent they talk to, with
  the right to create topics. Such a token reaches the topics it creates and
  those named for it, and no other topic of the person. Every other token is a
  program's: those that exist, those that the server's command makes, and a
  service's. The dashboard does not offer the choice yet, because no operation
  uses topics. **Consumer action:** none.

### Changed

- Revoking a token also ends the tokens that a refresh made from it. This holds
  for every token. Before, the newer one worked on until somebody revoked it or
  it ran out. **Consumer action:** none.
