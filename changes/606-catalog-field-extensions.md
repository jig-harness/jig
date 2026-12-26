---
release: minor
---

### Added

- `drive.change_areas_fields` in `.config/jig.yaml` declares extra change-area
  catalog fields (`area` and `validation`, each `boolean`, `string`, `string[]`,
  or a list of allowed values) for the shared catalog reader used by
  `change-areas resolve`, `change-areas check`, and `review` (when no
  `drive.validation_plan_command` is set). Undeclared fields and built-in field
  redeclarations are still rejected with their area and field name.
  **Consumer action:** none.
