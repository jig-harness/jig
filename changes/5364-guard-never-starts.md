---
release:
  harness: minor
---

### Fixed

- The driver no longer starts a Claude Code drive pass whose turn-budget guard does not run. Before a pass starts, it runs the guard once and does not start the pass when it gives no answer; the reason names what is missing, such as `bun` or the guard's file. When the guard stops answering in the middle of a pass, Claude Code 2.1.295 or later refuses the pass's next call instead of running it; an older one runs it, as before. The driver also does not start a pass when your own settings or the checkout's `.claude/settings.json` turn hooks off, since the guard would be off too; `disableAllHooks: false` in your own `--settings` overrules the checkout's, a file inside the checkout does not. The driver checks this first, and starts the guard outside the checkout, so the checkout's `bunfig.toml` does not apply to it. A session you start yourself is not affected. Nothing changes on native Windows, in the rounds of the small local loop, where Claude Code records no installed copy of the plugin, and where an organization's managed settings, a place the driver does not know, or a call of the pass itself switch hooks off.
  **Consumer action:** required at machine. If your own settings turn hooks off, enable them there. If the checkout's `.claude/settings.json` turns hooks off, enable them there or set `disableAllHooks: false` in the pass's own `--settings`, inline or in a file outside the checkout.
