---
release:
  hub: patch
---

### Fixed

- The Hub looks up CI checks by commit when deciding whether to offer a repair round, so large repositories' check histories no longer stall its listeners.
