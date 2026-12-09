---
release: patch
---

### Fixed

- The dispatch outcome log's `ended` row now records the model the pass's
  command line names, whichever source chose it and as its launch measured it:
  a drive's `drive.pass_model` or stage routing cell, a pickup's, follow-up's
  or steward's route, or a provider account's own `model`. A pass whose
  command line names no model reports `modelSource: "harness-default"`, so a
  report can tell the harness's own default from a model that was never
  recorded: a row from an earlier release, or a drive whose exit recorded
  none, with `model: null` and no `modelSource`.
