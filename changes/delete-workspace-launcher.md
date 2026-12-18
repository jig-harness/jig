---
release: minor
---

### Removed

- **Breaking:** The workspace launcher (`tools/launcher/`), which wired an
  issue tracker's "open in coding agent" button to a Herdr, Orca or Conductor
  workspace, is gone from the hosted-hub line; session start belongs to the
  hub and the rebuilt dispatcher. The Herdr and Orca workspace tools stay.
  The launcher and its documentation live on `main`.
  **Consumer action:** advised at machine. Keep a machine that still uses the
  launcher or its `launcher.yaml` on a release from `main`, and start sessions
  through the dispatcher or `do-item`. **Detect:** `text:launcher.yaml`.
