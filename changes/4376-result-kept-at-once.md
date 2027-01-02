---
release:
  harness: patch
---

### Fixed

- The result of a repair round or a follow-up is saved the moment its agent
  hands it over. A dispatcher that was restarted between then and the end of
  the agent's session lost the finished work. The next one now publishes it,
  each write once.
