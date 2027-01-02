---
release:
  harness: patch
---

### Security

- Merge readiness checks the pull request author's GitHub repository write
  permission before using their association to waive approval. Authors with
  read-only or unavailable permissions still need a qualifying approval unless
  the trusted automation rule applies.
