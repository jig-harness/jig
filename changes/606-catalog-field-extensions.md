---
release: minor
---

### Added

- `drive.change_areas_fields` in `.config/jig.yaml` declares extra change-area
  catalog fields: two optional maps, `area` and `validation`, each from a field
  name to its type (`boolean`, `string`, `string[]`, or a nonempty list of
  distinct non-empty, non-whitespace strings), for the
  shared catalog reader used by `change-areas resolve`, `change-areas check`,
  and `review` (when `drive.validation_plan_command` is unset). Explicit
  `--catalog` / composer `options.catalogPath` invocations stay standalone
  without reading Jig configuration. Undeclared catalog fields are still
  reported with their area and field name, and built-in field redeclarations
  are rejected at their configuration path (`drive.change_areas_fields.<scope>.<field>`).
  **Consumer action:** none.

### Changed

- `change-areas resolve` with a base (`--worktree --base`, a pull request's
  base branch, `--files` with `--base`) reads the configured catalog and its
  declared fields from that base instead of the checkout, so a change cannot
  declare a field for itself or reclassify its own files. An edit of the
  catalog counts once it is merged, and the command says so. A base that has
  no catalog exits 2, and one the clone does not hold exits 1, each with what
  to do. `followup` classifies by its policy branch the same way. An explicit
  `--catalog`, a composer's `catalogPath` and `change-areas check` are
  unchanged.
  **Consumer action:** required at configuration. In a CI job that resolves a pull request
  with `change-areas resolve`, fetch the base branch (`fetch-depth: 0`), and
  add a repository's first catalog to the base branch before the job runs.
  **Detect:** `text:change-areas resolve`.
