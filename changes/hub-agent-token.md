---
release:
  harness: patch
  hub: patch
---

### Added

- An administrator can make a token for an agent that holds only what it needs:
  `token hub.json <viewer> --class human-cli --capability work.read --repository
  acme/app`. If the Hub that still runs is of an earlier version and makes a
  wider token, the command ends that token, does not print it, and fails.
- `jig hub api` prints the Hub's description of every call that a token can
  make, as OpenAPI 3.1, and `jig hub call <operation> --payload '<object>'` makes
  any of them. A new call is refused to tokens until it is decided in the
  protocol.

### Changed

- No token holds `fleet.admin` any more. No call for tokens used it.
