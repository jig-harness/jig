---
release: patch
---

### Fixed

- `validate-labels` rejects an issue carrying more labels of a category than its `max`, so an issue with two `program:` labels is not filed or validated as complete.
- `file-issue` selects a label of a non-recommended category when the issue is the work its category's or its label's `notes` name, and the `program` category and its `hub-1.0` label say when an issue belongs to a delivery program.
