---
release:
  plugin: patch
---

### Changed

- Correction to the 0.214.0 release notes: `jig dispatch dashboard --access`
  printed its configured front in canonical URL form, with a lowercase
  hostname, the default HTTPS port omitted, and the trailing slash
  normalized. Front validation refused escaped semicolon path delimiters.
  **Consumer action:** none.

- Updated documentation and plugin references ([CONFIGURATION.md](../plugin/CONFIGURATION.md), [pr-labels.md](../plugin/protocol/pr-labels.md), [dispatched-passes.md](../plugin/skills/do-item/references/dispatched-passes.md), [state-labels.yml](../plugin/skills/drive-pr/templates/github/state-labels.yml), [GLOSSARY.md](../GLOSSARY.md), [FACTORY.md](../FACTORY.md), [ROADMAP.md](../ROADMAP.md), and retained design pages) to mark retired standalone dispatcher behavior from `main` as history on `hub-1.0`, clarify `stage_caps` and `priorities.start_policy` as validated-only legacy fields, and align merge guidance with the certified-head opt-in. **Consumer action:** none.
