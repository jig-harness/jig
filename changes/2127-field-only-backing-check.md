---
release:
  plugin: patch
  harness: patch
---

### Fixed

- `validate-labels.ts --check-tracker` in `/jig:file-issue` now checks every
  `field_only: true` taxonomy category, whether or not the current issue uses
  it, through the tracker interface once local taxonomy validation passes, and
  refuses any whose prefix maps to no field, to a field keeping an issue facet
  (`type`, `size` or `priority`), or to a field that cannot be resolved to one
  field of a supported type.
- The `/jig:audit` configuration check (`config-fit`) now reports a
  `field_only: true` category in the filing taxonomy that has no non-facet
  tracker field behind its prefix, both offline from `.config/jig.yaml` and
  online against the live Jira site when a field name aliases a facet field's
  id or a local configuration layer breaks the mapping.
- Updated `/jig:file-issue` `SKILL.md` rule 1 to pass `--json` on the exact
  validation commands and clarify that validation runs on the validation draft,
  and updated the `file-issue` [README](../plugin/skills/file-issue/README.md)
  setup step to leave `field_only: true` labels out of the labels that must
  exist in the tracker.
