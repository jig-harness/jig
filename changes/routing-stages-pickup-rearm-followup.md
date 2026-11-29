---
release: minor
---

### Changed

- The `pickup`, `rearm` and `followup` rows of `routing.stages` now take effect; until now only the steward read its row. do-item's route selects the model for the item's tier from the `pickup` row before `routing.models`, and its reasons name the field that chose the model. A drive the dispatcher starts runs as the `rearm` stage: its passes resolve their tiers through that row first, and with no `drive.pass_model` a Claude Code pass runs on the row's `claude-code.standard` model where it names one. A follow-up's pass runs on the `followup` row's `standard` model for the account's runtime where the row names one, and on the agent's own model otherwise. [Where each stage reads its row](../plugin/CONFIGURATION.md#the-open-model-vocabulary) has the details. **Consumer action:** advised at configuration. A host or repository that already sets one of these rows should check that the model it names is the one it wants for that stage, since the row now applies. **Detect:** `config:routing.stages.pickup`, `config:routing.stages.rearm`, `config:routing.stages.followup`.
