---
release:
  plugin: minor
---

### Removed

- **Breaking:** The workspace launcher (`tools/launcher/`), which wired an
  issue tracker's "open in coding agent" button to a Herdr, Orca or Conductor
  workspace, is gone from the hosted-hub line; session start belongs to the
  hub and the rebuilt dispatcher. The Herdr and Orca workspace tools stay.
  The launcher and its documentation stay available on `v0.442.6`.
  **Consumer action:** advised at machine, instructions. Where a tracker's
  "open in coding agent" button runs the launcher (set in
  `~/.linear/coding-tools.json` or `~/.linear/launcher.yaml` on the machine),
  keep the checkout the button points at on `v0.442.6`, or retire the button and
  start sessions through `do-item`. **Detect:**
  `text:launcher.yaml`, `text:open in coding agent`.
