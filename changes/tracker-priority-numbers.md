---
release:
  harness: patch
---

### Fixed

- Jig reads priority numbers from its tracker contract when interpreting GitHub
  and Jira priorities and showing facet diagnostics. Linear uses its own priority
  scale on reads and writes, with translation at the adapter.
