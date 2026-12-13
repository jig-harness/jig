---
release: minor
---

### Added

- `/jig:review` runs its read-only lens reviewers and a plan's design reviewer on a [`jig worker`](../plugin/README.md#running-isolated-workers) where the host admits one: it checks the role with `jig worker check`, hands every brief to one parallel `jig worker run --mode ro`, and reads each answer from the run's outbox. Routine reviews use the role `review`; a high-risk review uses `review-high-risk` and stays with the session unless the host configures that role. A role the host lacks or refuses falls back to the session's own reviewers, and the summary says which way each pass ran. A host that wants it configures `workers.roles.review` in its machine file. **Consumer action:** none.
