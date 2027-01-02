---
release:
  hub: patch
---

### Fixed

- When a database wait leaves a serving Hub too little time to sign a reply, the Hub no longer reports `recovery-paused` for that delay. The unsigned reply says that the Hub is busy or, for a request that may be sent only once, not to repeat it. Hosts do not act on these words yet, since they trust only a signed reply: they go on as before. A Hub that cannot reach its recovery log still reports `recovery-paused`.
