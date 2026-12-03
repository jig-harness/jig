---
release: minor
---

Issues can be held to their labels when they are opened, whatever filed them.

### Added

- `check-fields.ts check --issue <key>` checks one issue as it is opened: its
  type, priority and size, and a label of every group and category the label
  taxonomy requires. With `--settle` it reads an incomplete issue again
  before judging it, and with `--yes` moves it to triage with a comment
  naming what it lacks ([file-issue](../plugin/skills/file-issue/README.md)).
  **Consumer action:** advised at configuration. Run it on each new issue,
  on GitHub from a workflow on `issues: { types: [opened] }`.
- A label category can be `required: true`, with `not_required_on`, as a
  group can: label validation, the filing check and deferred review findings
  then ask for at least one of its labels. **Consumer action:** advised at
  configuration. Mark a category required only once every machine that files
  has this version, since an older one refuses the key; map it in the
  change-area catalog's tracker labels so deferrals can derive it, and set
  `followup.release_item_labels` where releases are tracked.
- `followup.release_item_labels` names the labels the dispatcher files a
  release tracker item with ([configuration](../plugin/CONFIGURATION.md)).
  **Consumer action:** advised at configuration. Set it only once every
  machine that runs the dispatcher or follow-ups has this version, since an
  older one refuses the key.
