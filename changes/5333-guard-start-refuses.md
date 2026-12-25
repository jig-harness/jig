---
release: patch
---

### Fixed

- Under Claude Code, a turn-budget guard that does not load or crashes inside an unattended drive pass now refuses the tool call (exit 2) with one plain reason. Before, it ended with a hook error, and the runtime ran the call although the pass's rule against direct pushes and merges had not been checked. Outside a drive pass a guard that fails still lets the call run. **Consumer action:** none.
