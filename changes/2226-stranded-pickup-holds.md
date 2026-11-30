---
release: patch
---

### Fixed

- A dispatched pickup whose session died without its wrapper recording an exit (for example when the host's agent runtime restarted without a reboot) no longer holds its item and a launch slot silently. Where this host judges the pickup's wrapper, supervisor and stage process all gone, its launch record reads as died: the slot is free again and the claimed item takes the stalled-pickup path (relaunched once in its tree under `dispatch.stalled_relaunch`, else reported as stalled). A pickup held only by launch records of unknown process for longer than the stranded-hold bound (30 minutes) raises one need, on the batch for a batch's pickup, naming the record, its account and workspace, what to settle first where a process may still run, and `jig dispatch clear <record>`; `jig ask pickup@<repo>#<key>` reports it in `waitsOn`.
