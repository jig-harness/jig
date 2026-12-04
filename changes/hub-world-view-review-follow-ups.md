---
release: patch
---

### Fixed

- The hub now deletes everything it should once its retention time passes.
  Its hourly clean-up skipped repositories it knew only from its own copy of
  pull requests and issues, and hosts that had only asked for changes, so
  their old rows stayed.
- When a webhook or a fresh read disagrees with what the hub holds about
  whether a pull request is open, whether it has the `drive` label, or which
  team an issue is in, and the two cannot be put in order, the hub no longer
  drops the difference or reports its copy as just confirmed. It reads the
  pull request or issue again.
- An issue that returned to a served team has its content cleared again when
  it leaves a second time. That second departure could be ignored.
- A webhook delivery processed more than seven days after it arrived is kept
  for as long as its content is, not removed ahead of it.
