---
release: minor
---

### Added

- Added the native Antigravity CLI adapter (`agy -p`, version `>= 1.5.30`)
  behind the [agent-harness interface](../docs/adr/ADR-0026-the-agent-harness-is-an-interface.md)
  (`plugin/shared/agent-harness/antigravity.ts`) without listing it in the
  plugin's [pass registry](../GLOSSARY.md#pass-registry), and registered it as an opt-in, disabled-by-default
  read-only tool in the [standalone harness](../packages/README.md#the-standalone-harness)
  and host dispatcher [admission](../GLOSSARY.md#antigravity-admission) path (`packages/dispatcher/`). Admission
  requires explicit repository and stage opt-in, a supported CLI version, an
  eligible isolated Linux host, a named user, an authorized [personal seat](../GLOSSARY.md#personal-seat), and
  an isolated per-user native profile (`JIG_ANTIGRAVITY_HOME`). The harness
  starts the client only for the attempt that admission names, with a deadline
  inside the user's grant (`JIG_ANTIGRAVITY_ADMISSION`). API-key,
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
