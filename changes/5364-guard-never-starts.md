---
release: patch
---

### Fixed

- A Claude Code drive pass no longer runs without its turn-budget guard. Before a pass starts, its driver runs the guard once and does not start the pass when it gives no answer; the reason names what is missing, such as `bun` or the guard's file. When the guard stops answering in the middle of a pass, Claude Code 2.1.295 or later refuses the pass's next call instead of running it; an older one runs it, as before. A session you start yourself is not affected. On native Windows nothing changes. **Consumer action:** none.
