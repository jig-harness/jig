---
release:
  plugin: patch
---

### Fixed

- Under Claude Code, a turn-budget guard that does not load, crashes, is killed, ends without an answer or gives none within 7 seconds (its input stalls, for example) now refuses the tool call inside an unattended drive pass (exit 2) with one plain reason. Before, the hook ended with an error or ran into its time limit, and the runtime ran the call although the pass's rule against direct pushes and merges had not been checked. Outside a drive pass a guard that fails still lets the call run. **Consumer action:** none.
