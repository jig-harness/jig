---
release:
  hub: minor
---

### Added

- Bind a repository and prepare the agents' account while a new hub waits
  before admitting work: collect and validate the three GitHub tokens, install
  their private files, bind the source, sign in `gh`, clone the repository and
  write `host.json`, `publisher.json` and `agent.env` (or complete the Codex
  device login). A rerun keeps valid files and resumes without repeating the
  binding.
