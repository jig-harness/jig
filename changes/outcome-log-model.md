---
release: patch
---

### Fixed

- The dispatch outcome log's `ended` row now records the model the pass's command line names, whichever source chose it. A re-arm or a pickup on a provider account that sets `model` reports that model instead of `null`. A pass whose command line names no model reports `modelSource: "harness-default"`, so a report can tell the harness's own default from a model that was never recorded (a row from an earlier release, with `model: null` and no `modelSource`).
