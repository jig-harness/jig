---
release:
  harness: minor
---

### Added

- The native Antigravity CLI adapter (`agy -p`, version `>= 1.5.30`)
  runs in the [standalone harness](../packages/README.md#the-standalone-harness).
  The plugin's [pass registry](../GLOSSARY.md#pass-registry) does not include
  it. The standalone harness
  runs it in the same checked isolation as Claude Code and Codex: a pickup
  proposes a change, a review only reads. The native client keeps and renews
  its own sign-in, from a directory of the Hub's own (`JIG_ANTIGRAVITY_HOME`),
  reaches Google's model hosts alone, and never the person's keyring;
  `jig limits antigravity` says whether it is signed in. The host dispatcher's
  [admission path](../GLOSSARY.md#antigravity-admission) checks the CLI
  version, repository and stage, named user and
  [personal seat](../GLOSSARY.md#personal-seat) against
  controlled fixtures. API-key,
  gateway, shared-account, and personal-seat billing routes stay distinct with
  no silent fallback, Google sign-in stays inside the native client with no raw
  OAuth tokens kept in logs or receipts, and disabling the route restores the
  previous routing policy without switching payer on an in-flight attempt.
  **Consumer action:** none.

### Changed

- Updated the [Antigravity CLI guidance](../plugin/README.md#antigravity-cli)
  to note opt-in headless `agy -p` (`>= 1.5.30`) support for bounded read-only
  workloads on a named user's own eligible seat, keeping raw inference proxying
  and sharing, pooling, or reselling personal seats prohibited.
  **Consumer action:** none.
