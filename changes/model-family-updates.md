---
release:
  harness: minor
---

### Changed

- The `terra`, `fable` and `astra` model families now name
  `gpt-6.1-terra`, `claude-fable-5-2` and `gpt-6.3-astra`.
  **Consumer action:** required at configuration, machine.
  Replace any explicit `gpt-5.6-terra` pin with `gpt-6.1-terra` before
  2026-12-23 at 20:00 UTC. On older Jig releases, declare that model as
  `execution` in `routing.model_tiers.codex` when selecting it in a routing
  table. The `terra` alias selects the new model after upgrading Jig.
  **Detect:** `config:routing.models.codex`, `config:routing.stages`,
  `text:gpt-5.6-terra`.
