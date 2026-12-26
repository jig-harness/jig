---
release: patch
---

### Fixed

- The driver no longer starts a Claude Code drive pass whose turn-budget guard does not run. Before a pass starts, it runs the guard once and does not start the pass when it gives no answer; the reason names what is missing, such as `bun` or the guard's file. When the guard stops answering in the middle of a pass, Claude Code 2.1.295 or later refuses the pass's next call instead of running it; an older one runs it, as before. The driver also does not start a pass when your own settings turn hooks off, since the guard would be off too. A session you start yourself is not affected. Nothing changes on native Windows, in the rounds of the small local loop, where Claude Code records no installed copy of the plugin, and where an organization's managed settings switch hooks off. **Consumer action:** none.
