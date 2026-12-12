---
release: patch
---

### Changed

- A same-user process in another cgroup, inside a PID namespace below the
  scan's — a container's — still counts as one the pass may have left: a
  helper the pass starts can move itself or its child between cgroups and
  create a PID namespace for its own children, so neither identifies the
  pass. So the scan still fails closed on it, and the drive-pr README now
  says so. A pass that starts a container therefore still stops the drive
  until a dedicated pass identity ships
  ([#2988](https://github.com/jig-harness/jig/issues/2988)).
