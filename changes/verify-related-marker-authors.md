---
release: patch
---

### Security

- GitHub related-issue migration verifies repository write access before trusting
  legacy markers based on the author's association with the repository. It skips
  those markers when access is read-only or cannot be verified.
