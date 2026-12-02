---
release: patch
---

### Fixed

- When a batch pickup stops on a question about a named item, claimed siblings that the question omits wait on the named item’s decision. Settling the question releases those siblings from the batch without asking for separate decisions.
