---
release: patch
---

### Fixed

- A Codex rollout's usage keeps its running total across a repeated `session_meta` record when the counter continues, instead of counting the whole total again. A counter whose own request equals the total, or whose total went down, still starts again.
