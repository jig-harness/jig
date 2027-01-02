---
release:
  plugin: patch
  harness: patch
---

### Fixed

- `validate-labels` rejects an issue carrying more labels of a category than its `max`, so `validate-labels` refuses an issue with two `program:` labels and `/jig:file-issue` (which runs it before writing) does not file one; direct tracker creation still checks only required facets, groups, and categories. Deferral-batch updates also refuse combined label sets that exceed a category's `max`.
- `file-issue` selects a label of a non-recommended category when evidence identifies that particular label from its own `notes` (or an open category's slug), never from category `notes` alone, asking or leaving it off when ambiguous; the `program` category and its `hub-1.0` label say when an issue belongs to that delivery program.
