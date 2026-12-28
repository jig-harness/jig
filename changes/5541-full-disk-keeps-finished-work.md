---
release: patch
---

### Fixed

- A dispatcher whose disk is full, read only or failing when an agent finishes
  no longer loses the finished work and no longer ends the host's other
  attempts. It keeps the attempt and its workspace, makes the refused write
  again until the disk takes it, and then publishes the result once. Meanwhile
  it takes no new work, and its log and its card in Health name the disk and
  the results that wait. A dispatcher that is restarted before the disk takes
  the result still spends that attempt. The agent's files stay on disk, and the
  log names their directory.
- A git command that fails on the publisher's own copy of a repository no longer
  hands finished work to a person at once, or ends it as a patch that does not
  apply. The dispatcher asks the disk itself whether it takes writes, waits when
  it does not, and otherwise repairs the copy, at most twice. When its objects
  are damaged again later, a person is told which directory to delete.
