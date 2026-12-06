---
release: patch
---

### Fixed

- Applied webhook bodies free admission capacity as soon as the hub applies them. Pending body bytes appear alongside the webhook counters.
- The hub limits marked reads per partition and resumes from a saved position when a burst uses its job time budget.
- The hub preserves GitHub's full delivery IDs when requesting redelivery, including IDs larger than JavaScript can represent exactly as numbers.
