---
release: minor
---

### Changed

- A dispatched follow-up pass runs on the standard tier for its account's
  runtime: the `followup` row of `routing.stages`, else `routing.models`,
  else the runtime's default (`sonnet` on Claude Code, `gpt-5.6-terra` on
  Codex), where it used to keep the agent's own model unless the stage row
  named one. A runtime with no cell anywhere still keeps the agent's own
  model. **Consumer action:** advised at machine, configuration. A host
  user file or repository that sets `routing.models` now chooses follow-up
  models too; to keep follow-ups on another model, set
  `routing.stages.followup.models.<runtime>.standard`
  ([where each stage reads its row](../plugin/CONFIGURATION.md#the-open-model-vocabulary)).
  **Detect:** `config:routing.models`.
- **Breaking:** The steward runs on the standard tier, chosen as a
  follow-up's is, instead of the complex tier, and keeps the agent's own
  model where no cell names one; a routing section that does not read holds
  its launch with the reason. A `complex` cell in the `steward` row of
  `routing.stages` no longer chooses its model.
  **Consumer action:** advised at configuration. To keep a stronger model
  for the steward, move the cell to
  `routing.stages.steward.models.<runtime>.standard`
  ([where each stage reads its row](../plugin/CONFIGURATION.md#the-open-model-vocabulary)).
  **Detect:** `config:routing.stages.steward`.

### Added

- The dispatcher reads `routing` for follow-up and steward passes from the
  dispatching host's user file and its `JIG__ROUTING__…` variables as well
  as the repository's default branch, the repository's cells over the
  host's, so a host can set these stages' models for every repository it
  dispatches. No other field, and no `JIG__` variable outside `routing`,
  is read from the host's layers; a host user file that does not read
  holds steward launches and leaves follow-ups on the agent's own model,
  with the reason on each launch. **Consumer action:** none.
