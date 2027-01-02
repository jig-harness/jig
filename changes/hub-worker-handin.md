---
release:
  harness: patch
  hub: patch
---

### Fixed

- Hub workers can check their hand-in before exiting. The harness names invalid fields, keeps a private copy for the host operator, and lets the worker correct the files once within the original attempt. The dashboard shows failed follow-ups and lets an operator request another attempt.
