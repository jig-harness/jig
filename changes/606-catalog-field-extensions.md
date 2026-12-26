---
release: minor
---

### Added

- `drive.change_areas_fields` in `.config/jig.yaml` declares extra change-area
  catalog fields (`area` and `validation`, each `boolean`, `string`, `string[]`,
  or a nonempty list of distinct non-empty, non-whitespace strings) for the
  shared catalog reader used by `change-areas resolve`, `change-areas check`,
  and `review` (when `drive.validation_plan_command` is unset). Explicit
  `--catalog` / composer `options.catalogPath` invocations stay standalone
  without reading Jig configuration. Undeclared catalog fields are still
  reported with their area and field name, and built-in field redeclarations
  are rejected at their configuration path (`drive.change_areas_fields.<scope>.<field>`).
  **Consumer action:** none.
